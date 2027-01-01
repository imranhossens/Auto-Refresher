// darkmode.js - True Dynamic Perceptual Dark Mode Engine
// Preserves actual colors on buttons, badges, images, videos, and colored icons
// while making every background, text, border, and monochrome icon crisp and visible.
(() => {
  if (window.__arDarkModeLoaded) {
    // Already running in this document; trigger a fresh sync if re-injected
    window.dispatchEvent(new CustomEvent('__ar_dm_resync'));
    return;
  }
  window.__arDarkModeLoaded = true;

  const STORAGE_KEY = 'darkModeConfig';
  const BASE_STYLE_ID = '__ar-dm-base-style';
  const FILTER_STYLE_ID = '__ar-dm-filter-style';
  const SHEET_STYLE_ID = '__ar-dm-sheet-overrides';
  const OVERLAY_ID = '__ar-dm-overlay';
  const TOAST_ID = '__ar-dm-toast';
  const FAST_CACHE_KEY = '__ar_dm_fast_v2';

  const DEFAULT_CONFIG = {
    enabled: false,
    applyAll: true,
    mode: 'smart', // 'smart' | 'charcoal' | 'dim' | 'invert'
    brightness: 100,
    contrast: 100,
    sepia: 0,
    grayscale: 0,
    dimImages: false,
    skipNativeDark: true,
    followSystem: false,
    scheduleEnabled: false,
    scheduleStart: '19:00',
    scheduleEnd: '07:00',
    shortcut: {
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      metaKey: true,
      code: 'KeyD',
      key: 'D',
      label: 'Cmd+D'
    },
    siteRules: {},
    pageRules: {},
    sitePrefs: {}
  };

  const MULTI_PART_TLDS = new Set([
    'co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'me.uk',
    'com.au', 'net.au', 'org.au', 'edu.au',
    'com.bd', 'org.bd', 'net.bd', 'edu.bd', 'gov.bd',
    'co.jp', 'ne.jp', 'or.jp', 'ac.jp',
    'co.in', 'net.in', 'org.in', 'ac.in',
    'com.br', 'com.mx', 'com.cn', 'com.sg', 'com.hk', 'com.tw', 'co.nz', 'co.za', 'co.kr'
  ]);

  const SKIP_TAGS = new Set([
    'SCRIPT', 'STYLE', 'LINK', 'META', 'NOSCRIPT', 'HEAD', 'TITLE',
    'BR', 'WBR', 'SOURCE', 'TRACK', 'PARAM', 'BASE', 'TEMPLATE'
  ]);

  const SVG_SHAPE_TAGS = new Set([
    'svg', 'path', 'circle', 'ellipse', 'rect', 'polygon', 'polyline', 'line', 'g', 'use', 'stop', 'symbol', 'text', 'tspan'
  ]);

  const STYLE_PROPS_TRACKED = [
    'background-color',
    'background-image',
    'color',
    '-webkit-text-fill-color',
    'border-top-color',
    'border-right-color',
    'border-bottom-color',
    'border-left-color',
    'outline-color',
    'box-shadow',
    'fill',
    'fill-opacity',
    'stroke',
    'stroke-opacity',
    'stop-color',
    'stop-opacity',
    'opacity',
    'mix-blend-mode',
    'isolation',
    'filter'
  ];

  let currentConfig = { ...DEFAULT_CONFIG };
  let isNativeDark = false;
  let currentlyApplied = false;
  let appliedMode = null;
  let lastUrl = location.href;
  let toastTimer = null;
  let isInternalMutation = false;

  // Reversible state tracking for instant, zero-refresh toggle off
  const originalInlineStyles = new WeakMap();
  const appliedInlineValues = new WeakMap(); // el -> Map<prop, value> written by us
  const originalImgSrcs = new WeakMap();
  const modifiedElements = new Set();
  const elementContextMap = new WeakMap(); // el -> { keepText: boolean, bgLum: number }
  const observedRoots = new Set();
  const activeObservers = new Set();
  const imgProbeCache = new Map(); // src -> { kind, dataUri } | 'pending'
  const imgProbeWaiters = new Map(); // src -> Set<Element>
  const sheetRuleCache = new WeakMap(); // CSSStyleSheet -> { isPureBlack, ruleCount, css }
  let styledThisFrame = new WeakSet();
  let styledFrameResetScheduled = false;
  let sharedProbeCanvas = null;
  let sharedProbeCtx = null;
  let isScrolling = false;
  let scrollStateTimer = 0;
  let lastNavRescanAt = 0;
  let pruneScheduled = false;
  let needsRescanOnVisible = false;
  let needsSheetSyncOnVisible = false;
  const parseRgbaCache = new Map();

  function scheduleIdle(fn, timeout = 300) {
    if (typeof requestIdleCallback === 'function') {
      requestIdleCallback(fn, { timeout });
    } else {
      setTimeout(fn, 16);
    }
  }

  function schedulePruneDisconnected() {
    if (pruneScheduled || modifiedElements.size < 2000) return;
    pruneScheduled = true;
    scheduleIdle(() => {
      pruneScheduled = false;
      for (const el of modifiedElements) {
        if (!el || !el.isConnected) {
          modifiedElements.delete(el);
        }
      }
    }, 1000);
  }

  function markStyledThisFrame(el) {
    styledThisFrame.add(el);
    if (!styledFrameResetScheduled) {
      styledFrameResetScheduled = true;
      requestAnimationFrame(() => {
        styledThisFrame = new WeakSet();
        styledFrameResetScheduled = false;
      });
    }
  }

  function drainOwnMutationRecords() {
    for (const obs of activeObservers) {
      try { obs.takeRecords(); } catch {}
    }
    if (headObserver) {
      try { headObserver.takeRecords(); } catch {}
    }
  }

  function recordAppliedStyle(el, prop, value) {
    let map = appliedInlineValues.get(el);
    if (!map) {
      map = new Map();
      appliedInlineValues.set(el, map);
    }
    map.set(prop, value);
  }

  // Batched processing queue: Map<Element, boolean> (value = forceReeval)
  const pendingElements = new Map();
  const pendingClassChecks = new Set();
  // Universal anti-loop circuit breaker (prevents CPU/heat spikes on ANY domain with CSS animations or framework ping-pong)
  const elementMutationBudget = new WeakMap(); // Element -> { count, windowStart, cooldownUntil }
  let rafHandle = 0;
  let flushThrottleTimer = 0;
  let consecutiveFlushFrames = 0;
  let lastFlushEndedAt = 0;
  let lastDebouncedRescanAt = 0;
  let headObserver = null;
  let rescanDebounceTimer = 0;
  let settleTimers = [];

  function shouldThrottleElementMutation(el) {
    if (!el || el.nodeType !== 1) return true;
    const now = performance.now();
    let rec = elementMutationBudget.get(el);
    if (!rec) {
      elementMutationBudget.set(el, { count: 1, windowStart: now, cooldownUntil: 0 });
      return false;
    }
    if (now < rec.cooldownUntil) return true;
    if (now - rec.windowStart > 2000) {
      rec.count = 1;
      rec.windowStart = now;
      return false;
    }
    rec.count += 1;
    if (rec.count > 4) {
      // Element is mutating in a tight loop (animation / Material ripple / framework state fight) -> cool down 10s
      rec.cooldownUntil = now + 10000;
      return true;
    }
    return false;
  }

  function clearSettleTimers() {
    for (const t of settleTimers) clearTimeout(t);
    settleTimers = [];
    if (rescanDebounceTimer) {
      clearTimeout(rescanDebounceTimer);
      rescanDebounceTimer = 0;
    }
    if (flushThrottleTimer) {
      clearTimeout(flushThrottleTimer);
      flushThrottleTimer = 0;
    }
    consecutiveFlushFrames = 0;
  }

  const isTopFrame = (() => {
    try {
      return window.self === window.top;
    } catch {
      return false;
    }
  })();

  // ---- Domain & Rule Matching ----

  function getMainDomain(hostname) {
    const clean = String(hostname || '').toLowerCase().replace(/^www\./, '');
    if (!clean || /^(\d+\.){3}\d+$/.test(clean) || clean === 'localhost' || !clean.includes('.')) {
      return clean;
    }
    const parts = clean.split('.');
    if (parts.length <= 2) return clean;
    const lastTwo = parts.slice(-2).join('.');
    if (MULTI_PART_TLDS.has(lastTwo) && parts.length >= 3) {
      return parts.slice(-3).join('.');
    }
    return lastTwo;
  }

  function getEffectiveUrlObj() {
    try {
      if (location.protocol === 'file:') return location;
      if (location.hostname) return location;
      if (window.parent && window.parent !== window) {
        try {
          if (window.parent.location && (window.parent.location.protocol === 'file:' || window.parent.location.hostname)) {
            return window.parent.location;
          }
        } catch {}
      }
      if (document.referrer && /^(https?|file):\/\//i.test(document.referrer)) {
        return new URL(document.referrer);
      }
    } catch {}
    return location;
  }

  function getHostKey() {
    try {
      const u = getEffectiveUrlObj();
      if (u.protocol === 'file:') return 'local-file';
      return (u.hostname || '').toLowerCase();
    } catch {
      return '';
    }
  }

  function getPageKey() {
    try {
      const u = getEffectiveUrlObj();
      let path = u.pathname || '/';
      if (path.length > 1 && path.endsWith('/')) path = path.slice(0, -1);
      if (u.protocol === 'file:') {
        return 'file://' + path;
      }
      if (!u.origin || u.origin === 'null') return '';
      return u.origin.toLowerCase() + path;
    } catch {
      return '';
    }
  }

  function getEffectiveSitePrefs(config) {
    if (!config || !config.sitePrefs) return null;
    const hostKey = getHostKey();
    if (!hostKey) return null;
    if (config.sitePrefs[hostKey]) return config.sitePrefs[hostKey];
    const noWww = hostKey.replace(/^www\./, '');
    if (config.sitePrefs[noWww]) return config.sitePrefs[noWww];
    const main = getMainDomain(hostKey);
    if (main && config.sitePrefs[main]) return config.sitePrefs[main];
    return null;
  }

  function resolveEffectiveConfig(config) {
    const prefs = getEffectiveSitePrefs(config);
    if (!prefs) return config;
    return {
      ...config,
      mode: prefs.mode || config.mode,
      brightness: typeof prefs.brightness === 'number' ? prefs.brightness : config.brightness,
      contrast: typeof prefs.contrast === 'number' ? prefs.contrast : config.contrast,
      sepia: typeof prefs.sepia === 'number' ? prefs.sepia : config.sepia,
      dimImages: typeof prefs.dimImages === 'boolean' ? prefs.dimImages : config.dimImages
    };
  }

  function findSiteRule(siteRules, hostKey) {
    if (!siteRules || !hostKey) return null;
    if (siteRules[hostKey]) return { key: hostKey, value: siteRules[hostKey] };
    const noWww = hostKey.replace(/^www\./, '');
    if (siteRules[noWww]) return { key: noWww, value: siteRules[noWww] };
    const mainDomain = getMainDomain(hostKey);
    if (mainDomain && siteRules[mainDomain]) {
      return { key: mainDomain, value: siteRules[mainDomain] };
    }
    const parts = noWww.split('.');
    for (let i = 1; i < parts.length - 1; i++) {
      const candidate = parts.slice(i).join('.');
      if (siteRules[candidate]) return { key: candidate, value: siteRules[candidate] };
    }
    return null;
  }

  function isWithinSchedule(startStr, endStr) {
    const parseMins = (s) => {
      const [h, m] = String(s || '00:00').split(':').map(Number);
      return (isNaN(h) ? 0 : h) * 60 + (isNaN(m) ? 0 : m);
    };
    const now = new Date();
    const cur = now.getHours() * 60 + now.getMinutes();
    const start = parseMins(startStr);
    const end = parseMins(endStr);
    if (start === end) return true;
    return start < end ? cur >= start && cur < end : cur >= start || cur < end;
  }

  // ---- Perceptual Color Math ----

  function clamp255(v) {
    return Math.max(0, Math.min(255, Math.round(v)));
  }

  function linearToSrgbByte(c) {
    const clamped = Math.max(0, Math.min(1, c));
    const s = clamped <= 0.0031308 ? 12.92 * clamped : 1.055 * Math.pow(clamped, 1 / 2.4) - 0.055;
    return clamp255(s * 255);
  }

  function oklabToRgba(L, a, b, alpha) {
    const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
    const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
    const s_ = L - 0.0894841775 * a - 1.2914855480 * b;
    const l3 = l_ * l_ * l_;
    const m3 = m_ * m_ * m_;
    const s3 = s_ * s_ * s_;
    const r = +4.0767416621 * l3 - 3.3077115913 * m3 + 0.2309699292 * s3;
    const g = -1.2684380046 * l3 + 2.6097574011 * m3 - 0.3413193965 * s3;
    const bl = -0.0041960863 * l3 - 0.7034186147 * m3 + 1.7076147010 * s3;
    return {
      r: linearToSrgbByte(r),
      g: linearToSrgbByte(g),
      b: linearToSrgbByte(bl),
      a: alpha
    };
  }

  function parseAlphaToken(tok) {
    if (tok === undefined || tok === null || tok === '') return 1;
    const trimmed = String(tok).trim();
    const val = trimmed.endsWith('%') ? parseFloat(trimmed) / 100 : parseFloat(trimmed);
    return isNaN(val) ? 1 : Math.max(0, Math.min(1, val));
  }

  function parseRgba(str) {
    if (!str || str === 'none' || str === 'transparent') return null;
    const cached = parseRgbaCache.get(str);
    if (cached !== undefined) return cached;
    const res = parseRgbaUncached(str);
    if (parseRgbaCache.size >= 512) parseRgbaCache.clear();
    parseRgbaCache.set(str, res);
    return res;
  }

  function parseRgbaUncached(str) {
    const trimmed = str.trim();
    const lower = trimmed.toLowerCase();

    // Fast path: rgb() / rgba()
    if (lower.startsWith('rgb')) {
      const m = trimmed.match(/rgba?\(\s*([\d.]+%?)[,\s]+([\d.]+%?)[,\s]+([\d.]+%?)(?:[\s,/]+([\d.]+%?))?\s*\)/i);
      if (!m) return null;
      const ch = (t) => t.endsWith('%') ? (parseFloat(t) / 100) * 255 : parseFloat(t);
      const r = Math.max(0, Math.min(255, ch(m[1])));
      const g = Math.max(0, Math.min(255, ch(m[2])));
      const b = Math.max(0, Math.min(255, ch(m[3])));
      const a = parseAlphaToken(m[4]);
      if (isNaN(r) || isNaN(g) || isNaN(b)) return null;
      return { r, g, b, a };
    }

    // Modern CSS: oklch(L C H [/ A]) (Tailwind v4, Radix, Shadcn, Chrome 111+)
    if (lower.startsWith('oklch(')) {
      const m = trimmed.match(/oklch\(\s*([\d.]+%?)\s+([\d.]+%?)\s+([\d.-]+(?:deg|rad|grad|turn)?|none)(?:\s*\/\s*([\d.]+%?))?\s*\)/i);
      if (!m) return null;
      const L = m[1].endsWith('%') ? parseFloat(m[1]) / 100 : parseFloat(m[1]);
      const C = m[2].endsWith('%') ? (parseFloat(m[2]) / 100) * 0.4 : parseFloat(m[2]);
      let hDeg = 0;
      if (m[3] && m[3].toLowerCase() !== 'none') {
        const rawH = m[3].toLowerCase();
        if (rawH.endsWith('rad')) hDeg = (parseFloat(rawH) * 180) / Math.PI;
        else if (rawH.endsWith('turn')) hDeg = parseFloat(rawH) * 360;
        else if (rawH.endsWith('grad')) hDeg = parseFloat(rawH) * 0.9;
        else hDeg = parseFloat(rawH);
      }
      if (isNaN(L) || isNaN(C) || isNaN(hDeg)) return null;
      const hRad = (hDeg * Math.PI) / 180;
      return oklabToRgba(L, C * Math.cos(hRad), C * Math.sin(hRad), parseAlphaToken(m[4]));
    }

    // Modern CSS: oklab(L a b [/ A])
    if (lower.startsWith('oklab(')) {
      const m = trimmed.match(/oklab\(\s*([\d.]+%?)\s+([\d.-]+%?)\s+([\d.-]+%?)(?:\s*\/\s*([\d.]+%?))?\s*\)/i);
      if (!m) return null;
      const L = m[1].endsWith('%') ? parseFloat(m[1]) / 100 : parseFloat(m[1]);
      const a = m[2].endsWith('%') ? (parseFloat(m[2]) / 100) * 0.4 : parseFloat(m[2]);
      const b = m[3].endsWith('%') ? (parseFloat(m[3]) / 100) * 0.4 : parseFloat(m[3]);
      if (isNaN(L) || isNaN(a) || isNaN(b)) return null;
      return oklabToRgba(L, a, b, parseAlphaToken(m[4]));
    }

    // Modern CSS: color(srgb r g b [/ A]) or color(display-p3 r g b [/ A])
    if (lower.startsWith('color(')) {
      const m = trimmed.match(/color\(\s*(?:srgb|srgb-linear|display-p3|a98-rgb|prophoto-rgb|rec2020)\s+([\d.-]+%?)\s+([\d.-]+%?)\s+([\d.-]+%?)(?:\s*\/\s*([\d.]+%?))?\s*\)/i);
      if (!m) return null;
      const toByte = (t) => clamp255((t.endsWith('%') ? parseFloat(t) / 100 : parseFloat(t)) * 255);
      const r = toByte(m[1]);
      const g = toByte(m[2]);
      const b = toByte(m[3]);
      if (isNaN(r) || isNaN(g) || isNaN(b)) return null;
      return { r, g, b, a: parseAlphaToken(m[4]) };
    }

    // Modern CSS: lab(L a b [/ A]) & lch(L C H [/ A])
    if (lower.startsWith('lab(') || lower.startsWith('lch(')) {
      const isLch = lower.startsWith('lch(');
      const m = trimmed.match(/(?:lab|lch)\(\s*([\d.]+%?)\s+([\d.-]+%?)\s+([\d.-]+(?:deg|rad|grad|turn)?|none)(?:\s*\/\s*([\d.]+%?))?\s*\)/i);
      if (!m) return null;
      const L = m[1].endsWith('%') ? parseFloat(m[1]) : parseFloat(m[1]);
      let aVal = 0, bVal = 0;
      if (isLch) {
        const C = m[2].endsWith('%') ? (parseFloat(m[2]) / 100) * 150 : parseFloat(m[2]);
        let hDeg = 0;
        if (m[3] && m[3].toLowerCase() !== 'none') {
          const rawH = m[3].toLowerCase();
          if (rawH.endsWith('rad')) hDeg = (parseFloat(rawH) * 180) / Math.PI;
          else if (rawH.endsWith('turn')) hDeg = parseFloat(rawH) * 360;
          else if (rawH.endsWith('grad')) hDeg = parseFloat(rawH) * 0.9;
          else hDeg = parseFloat(rawH);
        }
        const hRad = (hDeg * Math.PI) / 180;
        aVal = C * Math.cos(hRad);
        bVal = C * Math.sin(hRad);
      } else {
        aVal = m[2].endsWith('%') ? (parseFloat(m[2]) / 100) * 125 : parseFloat(m[2]);
        bVal = m[3].endsWith('%') ? (parseFloat(m[3]) / 100) * 125 : parseFloat(m[3]);
      }
      if (isNaN(L) || isNaN(aVal) || isNaN(bVal)) return null;
      // CIE Lab (D50) -> XYZ (D50) -> XYZ (D65) -> linear sRGB
      const fy = (L + 16) / 116;
      const fx = aVal / 500 + fy;
      const fz = fy - bVal / 200;
      const eps = 216 / 24389, kappa = 24389 / 27;
      const xr = fx * fx * fx > eps ? fx * fx * fx : (116 * fx - 16) / kappa;
      const yr = L > kappa * eps ? Math.pow((L + 16) / 116, 3) : L / kappa;
      const zr = fz * fz * fz > eps ? fz * fz * fz : (116 * fz - 16) / kappa;
      const X = xr * 0.96422, Y = yr * 1.0, Z = zr * 0.82521;
      const rLin = 3.1338561 * X - 1.6168667 * Y - 0.4906146 * Z;
      const gLin = -0.9787684 * X + 1.9161415 * Y + 0.0334540 * Z;
      const bLin = 0.0719453 * X - 0.2289914 * Y + 1.4052427 * Z;
      return {
        r: linearToSrgbByte(rLin),
        g: linearToSrgbByte(gLin),
        b: linearToSrgbByte(bLin),
        a: parseAlphaToken(m[4])
      };
    }

    // hsl() / hsla()
    if (lower.startsWith('hsl')) {
      return parseHslColor(trimmed);
    }

    return null;
  }

  function rgbToHsl(r, g, b) {
    const rn = r / 255;
    const gn = g / 255;
    const bn = b / 255;
    const max = Math.max(rn, gn, bn);
    const min = Math.min(rn, gn, bn);
    const d = max - min;
    let h = 0;
    const l = (max + min) / 2;
    const s = d === 0 ? 0 : d / (1 - Math.abs(2 * l - 1));
    if (d !== 0) {
      if (max === rn) h = ((gn - bn) / d + (gn < bn ? 6 : 0)) * 60;
      else if (max === gn) h = ((bn - rn) / d + 2) * 60;
      else h = ((rn - gn) / d + 4) * 60;
    }
    return { h, s, l, chroma: d };
  }

  function hslToRgb(h, s, l) {
    const c = (1 - Math.abs(2 * l - 1)) * s;
    const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
    const m = l - c / 2;
    let r1 = 0, g1 = 0, b1 = 0;
    if (h < 60) { r1 = c; g1 = x; }
    else if (h < 120) { r1 = x; g1 = c; }
    else if (h < 180) { g1 = c; b1 = x; }
    else if (h < 240) { g1 = x; b1 = c; }
    else if (h < 300) { r1 = x; b1 = c; }
    else { r1 = c; b1 = x; }
    return {
      r: Math.round((r1 + m) * 255),
      g: Math.round((g1 + m) * 255),
      b: Math.round((b1 + m) * 255)
    };
  }

  function relativeLuminance(r, g, b) {
    const lin = (v) => {
      const n = v / 255;
      return n <= 0.03928 ? n / 12.92 : Math.pow((n + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
  }

  function formatRgba(r, g, b, a) {
    return a >= 0.999 ? `rgb(${r}, ${g}, ${b})` : `rgba(${r}, ${g}, ${b}, ${Number(a.toFixed(3))})`;
  }

  // Classify and transform a background color.
  // Pure Solid Black (#000000) is the default ('smart' / 'amoled'), with 'charcoal' as soft dark gray.
  // Returns { changed, css, keepText, bgLum }
  function transformBackgroundColor(rgba, isPureBlack, isInteractiveButton) {
    if (!rgba || rgba.a < 0.05) {
      return { changed: false, css: null, keepText: false, bgLum: null };
    }
    const { h, s, l, chroma } = rgbToHsl(rgba.r, rgba.g, rgba.b);
    const origLum = relativeLuminance(rgba.r, rgba.g, rgba.b);

    // 1. Vibrant / colored buttons, badges, brand headers, status pills -> KEEP 100% ACTUAL COLOR!
    const chromaThreshold = isInteractiveButton ? 0.14 : 0.19;
    if (chroma >= chromaThreshold && l <= 0.76) {
      return { changed: false, css: null, keepText: true, bgLum: origLum };
    }

    // 2. Already dark background
    if (l <= 0.28) {
      // If a dark surface has very low alpha (e.g. rgba(0,0,0,0.08) subtle gray card/shape on white),
      // invert it into a visible subtle light tint on pure black so it never disappears!
      if (rgba.a <= 0.32 && chroma < 0.15) {
        const liftedAlpha = Math.min(0.24, rgba.a * 1.5 + 0.05);
        return {
          changed: true,
          css: formatRgba(225, 230, 240, liftedAlpha),
          keepText: false,
          bgLum: liftedAlpha * 0.14
        };
      }
      // In Pure Black mode, deepen neutral dark-gray panels/banners (e.g. #44474a, #3c4043, #2b2e35)
      // into solid dark obsidian so there are no washed-out gray patches!
      if (isPureBlack && chroma < 0.12 && l > 0.05) {
        const targetL = isInteractiveButton
          ? Math.min(0.11, Math.max(0.075, l * 0.42))
          : Math.min(0.075, Math.max(0.025, l * 0.26));
        const rgb = hslToRgb(225, 0.08, targetL);
        return {
          changed: true,
          css: formatRgba(rgb.r, rgb.g, rgb.b, rgba.a),
          keepText: false,
          bgLum: relativeLuminance(rgb.r, rgb.g, rgb.b)
        };
      }
      return { changed: false, css: null, keepText: true, bgLum: origLum };
    }

    // 3. Light pastel / tinted surface (e.g., Gmail selected row #d3e3fd, info banners)
    // In Pure Black mode, keep these as sleek very-dark obsidian surfaces with minimal tint
    // so the whole app stays unified black while still clearly identifying selected rows & sections!
    if (l > 0.72 && chroma >= (isPureBlack ? 0.16 : 0.08)) {
      const targetL = isPureBlack
        ? 0.085 + (1 - l) * 0.14
        : 0.14 + (1 - l) * 0.22;
      const targetS = isPureBlack
        ? Math.min(0.16, s * 0.22)
        : Math.max(0.24, Math.min(0.52, s * 0.58));
      const rgb = hslToRgb(h, targetS, Math.min(isPureBlack ? 0.13 : 0.24, targetL));
      return {
        changed: true,
        css: formatRgba(rgb.r, rgb.g, rgb.b, rgba.a),
        keepText: false,
        bgLum: relativeLuminance(rgb.r, rgb.g, rgb.b)
      };
    }

    // 4. Light neutral surface (white, off-white, light gray) -> Pure solid #000000 base with clear column/card separation
    if (l > 0.50) {
      if (isPureBlack) {
        // White / light interactive buttons -> elevated solid dark button (#141720) instead of pure #000000 black hole!
        if (isInteractiveButton && l >= 0.90) {
          return {
            changed: true,
            css: formatRgba(20, 23, 32, rgba.a),
            keepText: false,
            bgLum: 0.009
          };
        }
        // Pure white & near-white (#ffffff / #fafafa) -> pure solid #000000
        if (l >= 0.96) {
          return {
            changed: true,
            css: formatRgba(0, 0, 0, rgba.a),
            keepText: false,
            bgLum: 0
          };
        }
        // Subtle off-white sidebars, secondary columns, headers (#f8f9fa, #f5f5f7, #f1f3f4) -> #07080b
        if (l >= 0.88) {
          return {
            changed: true,
            css: formatRgba(7, 8, 11, rgba.a),
            keepText: false,
            bgLum: 0.002
          };
        }
        // Distinct light-gray cards, chips, table headers, banners (#e8eaed, #e5e7eb, #dadce0) -> #0e1016
        if (l >= 0.72) {
          return {
            changed: true,
            css: formatRgba(14, 16, 22, rgba.a),
            keepText: false,
            bgLum: 0.005
          };
        }
        // Mid-light gray surfaces -> deep solid dark #12151c..#161922
        const targetL = Math.min(0.095, 0.065 + (0.72 - l) * 0.12);
        const rgb = hslToRgb(225, 0.09, targetL);
        return {
          changed: true,
          css: formatRgba(rgb.r, rgb.g, rgb.b, rgba.a),
          keepText: false,
          bgLum: relativeLuminance(rgb.r, rgb.g, rgb.b)
        };
      } else {
        // Soft Charcoal mode
        const inv = 1 - l;
        const targetL = Math.min(0.27, 0.085 + inv * 0.38);
        const targetS = s > 0.03 ? Math.min(0.14, s * 0.45) : 0.08;
        const targetH = s > 0.03 ? h : 225;
        const rgb = hslToRgb(targetH, targetS, targetL);
        return {
          changed: true,
          css: formatRgba(rgb.r, rgb.g, rgb.b, rgba.a),
          keepText: false,
          bgLum: relativeLuminance(rgb.r, rgb.g, rgb.b)
        };
      }
    }

    // 5. Mid-gray neutral surface (0.28 < l <= 0.50)
    if (chroma < 0.14) {
      const targetL = isPureBlack ? Math.min(0.085, Math.max(0.04, l * 0.17)) : Math.max(0.17, l * 0.58);
      const rgb = hslToRgb(h, Math.min(0.12, s), targetL);
      return {
        changed: true,
        css: formatRgba(rgb.r, rgb.g, rgb.b, rgba.a),
        keepText: false,
        bgLum: relativeLuminance(rgb.r, rgb.g, rgb.b)
      };
    }

    // Saturated mid-dark tone -> preserve actual color
    return { changed: false, css: null, keepText: true, bgLum: origLum };
  }

  // Transform text or monochrome icon foreground color for full visibility on dark surfaces
  function transformForegroundColor(rgba, keepText, bgLum, isIcon = false) {
    if (!rgba || rgba.a < 0.05) return null;

    const { h, s, l, chroma } = rgbToHsl(rgba.r, rgba.g, rgba.b);
    const lum = relativeLuminance(rgba.r, rgba.g, rgba.b);
    const effectiveBgLum = typeof bgLum === 'number' ? bgLum : 0.015;

    // Inside a preserved bright colored button/badge or bright banner (e.g. yellow/cyan/white-badge):
    // Keep exact original dark text/icons because the surface itself is bright!
    if (keepText && effectiveBgLum > 0.18) {
      return null;
    }

    // Contrast ratio helper (WCAG)
    const contrastRatio = (l1, l2) => (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    const minContrast = isIcon ? 3.5 : 4.5;

    // Boost low-alpha dark/neutral foregrounds (e.g. Material rgba(0,0,0,0.54) icons/labels)
    // so they never look dim or washed out against dark backgrounds.
    const boostedAlpha = rgba.a < 0.72
      ? Math.min(0.92, Math.max(rgba.a, rgba.a * 1.28 + 0.14))
      : rgba.a;

    // Already well-visible light or bright color on dark surface -> keep exact original color!
    if (contrastRatio(lum, effectiveBgLum) >= minContrast && l >= 0.55 && rgba.a >= 0.72) {
      return null;
    }

    // Colored text / links / colored icons (blue links, red errors, green statuses, orange warnings)
    if (chroma >= 0.14 || s >= 0.30) {
      // Preserve exact hue & vividness, only lift lightness until cleanly visible on dark!
      if (l >= 0.60 && contrastRatio(lum, effectiveBgLum) >= (isIcon ? 3.5 : 4.2) && rgba.a >= 0.72) {
        return null;
      }
      const targetL = Math.max(0.66, Math.min(0.78, 0.64 + (0.55 - Math.min(0.55, l)) * 0.22));
      const targetS = Math.min(0.95, Math.max(s, 0.58));
      const rgb = hslToRgb(h, targetS, targetL);
      return formatRgba(rgb.r, rgb.g, rgb.b, boostedAlpha);
    }

    // Dark or mid-gray neutral text / monochrome icon -> crisp high-visibility light foreground
    if (l < 0.70 || rgba.a < 0.72) {
      const targetL = Math.max(0.76, Math.min(0.96, 0.96 - Math.min(l, 0.65) * 0.30));
      const rgb = hslToRgb(220, 0.08, targetL);
      return formatRgba(rgb.r, rgb.g, rgb.b, boostedAlpha);
    }

    return null;
  }

  function transformBorderColor(rgba, keepText) {
    if (!rgba || rgba.a < 0.05) return null;
    if (keepText) return null;
    const { h, s, l, chroma } = rgbToHsl(rgba.r, rgba.g, rgba.b);

    // Colored border (e.g., blue focus ring, red error border, green badge outline) -> preserve hue!
    if (chroma >= 0.16) {
      if (l > 0.75) {
        // Very pale pastel border (e.g. light blue border around info banner) -> rich dark tinted border
        const rgb = hslToRgb(h, Math.max(0.35, s * 0.75), 0.30);
        return formatRgba(rgb.r, rgb.g, rgb.b, rgba.a);
      }
      if (l < 0.30) {
        const rgb = hslToRgb(h, Math.min(0.9, Math.max(s, 0.5)), 0.52);
        return formatRgba(rgb.r, rgb.g, rgb.b, rgba.a);
      }
      return null;
    }

    // Light neutral border (#e5e7eb, #d2d2d7, #fff) -> refined dark border
    if (l > 0.55) {
      const targetL = Math.max(0.20, Math.min(0.32, 0.22 + (1 - l) * 0.25));
      const rgb = hslToRgb(225, 0.08, targetL);
      return formatRgba(rgb.r, rgb.g, rgb.b, Math.min(rgba.a, 0.85));
    }

    // Dark or semi-transparent dark dividers (e.g. Material/Apple/Notion rgba(0,0,0,0.12)) -> crisp visible divider on black!
    if (l < 0.22) {
      if (rgba.a < 0.65) {
        const liftedAlpha = Math.min(0.42, Math.max(0.16, rgba.a * 1.45));
        return formatRgba(255, 255, 255, liftedAlpha);
      }
      const rgb = hslToRgb(225, 0.08, 0.34);
      return formatRgba(rgb.r, rgb.g, rgb.b, rgba.a);
    }

    return null;
  }

  function splitTopLevelCssCommas(str) {
    const parts = [];
    let depth = 0;
    let start = 0;
    let inStr = '';
    for (let i = 0; i < str.length; i++) {
      const ch = str[i];
      if (inStr) {
        if (ch === '\\') { i++; continue; }
        if (ch === inStr) inStr = '';
      } else if (ch === '"' || ch === "'") {
        inStr = ch;
      } else if (ch === '(') {
        depth++;
      } else if (ch === ')') {
        if (depth > 0) depth--;
      } else if (ch === ',' && depth === 0) {
        parts.push(str.slice(start, i).trim());
        start = i + 1;
      }
    }
    const tail = str.slice(start).trim();
    if (tail) parts.push(tail);
    return parts;
  }

  function transformGradientBackground(bgImage, isAmoled, isInteractiveButton = false) {
    if (!bgImage || bgImage === 'none' || !bgImage.includes('gradient(')) return null;
    const colorTokenRe = /(?:rgba?|oklch|oklab|lab|lch|hsla?|color)\([^)]+\)/gi;
    const layers = splitTopLevelCssCommas(bgImage);
    let anyChanged = false;
    let firstLayerKeptVibrant = false;
    let firstLayerLum = null;

    // Transform EACH background-image layer independently!
    // This fixes gradient-border pill buttons (e.g. linear-gradient(#fff,#fff), linear-gradient(purple,cyan)):
    // layer 0 (white interior fill) becomes dark while layer 1 (vibrant border) stays 100% authentic!
    const nextLayers = layers.map((layer, idx) => {
      if (!layer.includes('gradient(')) return layer;
      const matches = layer.match(colorTokenRe);
      if (!matches || matches.length === 0) return layer;

      let hasLightNeutralStop = false;
      let isVibrantLayer = false;
      let lumSum = 0;
      let lumCount = 0;
      for (const m of matches) {
        const rgba = parseRgba(m);
        if (!rgba || rgba.a < 0.05) continue;
        const { l, chroma } = rgbToHsl(rgba.r, rgba.g, rgba.b);
        lumSum += relativeLuminance(rgba.r, rgba.g, rgba.b);
        lumCount++;
        if (chroma >= 0.22 && l <= 0.74) {
          isVibrantLayer = true;
        }
        if (l > 0.62) hasLightNeutralStop = true;
      }

      if (isVibrantLayer) {
        if (idx === 0) {
          firstLayerKeptVibrant = true;
          firstLayerLum = lumCount > 0 ? lumSum / lumCount : 0.22;
        }
        return layer;
      }

      if (!hasLightNeutralStop) return layer;

      const transformedLayer = layer.replace(colorTokenRe, (token) => {
        const rgba = parseRgba(token);
        if (!rgba) return token;
        const res = transformBackgroundColor(rgba, isAmoled, isInteractiveButton);
        return res.changed && res.css ? res.css : token;
      });

      if (transformedLayer !== layer) {
        anyChanged = true;
        if (idx === 0) firstLayerLum = isAmoled ? 0.011 : 0.02;
      }
      return transformedLayer;
    });

    if (anyChanged) {
      return {
        keepText: firstLayerKeptVibrant,
        css: nextLayers.join(', '),
        bgLum: firstLayerLum
      };
    }
    if (firstLayerKeptVibrant) {
      return { keepText: true, css: null, bgLum: firstLayerLum };
    }
    return null;
  }

  function transformBoxShadow(shadow, needsEdgeRing = false) {
    if (!shadow || shadow === 'none') return null;
    let changed = false;
    // Detect 1px-2px hairline / inset column dividers & card ring shadows (e.g. inset -1px 0 0 rgba(0,0,0,0.12))
    const isHairline = /(?:inset\s+)?(?:-?\d+px\s+){2}0(?:px)?\s+(?:1|2)px|0(?:px)?\s+0(?:px)?\s+0(?:px)?\s+1px|inset\s+(?:0|-?1px)\s+(?:0|-?1px)\s+0/i.test(shadow);
    const next = shadow.replace(/(?:rgba?|oklch|oklab|hsla?|color)\([^)]+\)/gi, (token) => {
      const rgba = parseRgba(token);
      if (!rgba || rgba.a < 0.04) return token;
      const { l, chroma } = rgbToHsl(rgba.r, rgba.g, rgba.b);
      if (chroma < 0.14) {
        if (l > 0.55) {
          changed = true;
          return formatRgba(255, 255, 255, isHairline ? 0.20 : Math.min(rgba.a, 0.12));
        }
        if (isHairline && l < 0.25) {
          changed = true;
          return formatRgba(255, 255, 255, Math.min(0.34, Math.max(0.18, rgba.a * 1.5)));
        }
      }
      return token;
    });
    // Elevated buttons, dropdowns, modals, and cards that relied solely on dark drop shadows
    // become invisible on pure black -> add a subtle crisp 1px inset ring for clear boundaries!
    if (needsEdgeRing && !isHairline) {
      return `${next}, inset 0 0 0 1px rgba(255, 255, 255, 0.16)`;
    }
    return changed ? next : null;
  }

  // ---- Inline Style Save / Restore (Zero-Refresh Instant Reversal + Batched Writes) ----
  let batchWrites = null;
  let batchAttrWrites = null;
  let pendingIframes = null;

  function setTrackedAttr(el, attrName) {
    if (!el || !el.setAttribute) return;
    if (el.getAttribute(attrName) === '1') return;
    if (batchAttrWrites) {
      batchAttrWrites.push(el, attrName);
      modifiedElements.add(el);
      return;
    }
    isInternalMutation = true;
    try {
      el.setAttribute(attrName, '1');
      modifiedElements.add(el);
      drainOwnMutationRecords();
    } finally {
      isInternalMutation = false;
    }
  }

  function setTrackedStyle(el, prop, value) {
    if (!el || !el.style) return;
    if (el.style.getPropertyValue(prop) === value && el.style.getPropertyPriority(prop) === 'important') {
      recordAppliedStyle(el, prop, value);
      return;
    }
    let saved = originalInlineStyles.get(el);
    if (!saved) {
      saved = {};
      originalInlineStyles.set(el, saved);
    }
    if (!(prop in saved)) {
      saved[prop] = {
        value: el.style.getPropertyValue(prop),
        priority: el.style.getPropertyPriority(prop)
      };
    }
    recordAppliedStyle(el, prop, value);
    if (batchWrites) {
      batchWrites.push(el, prop, value);
      modifiedElements.add(el);
      return;
    }
    isInternalMutation = true;
    try {
      el.style.setProperty(prop, value, 'important');
      // Store Chrome's normalized property string so MutationObserver never sees false mismatches (e.g. #1c1e26 vs rgb(28, 30, 38))
      recordAppliedStyle(el, prop, el.style.getPropertyValue(prop));
      modifiedElements.add(el);
      markStyledThisFrame(el);
      drainOwnMutationRecords();
    } finally {
      isInternalMutation = false;
    }
  }

  function setTrackedImgSrc(img, newSrc) {
    if (!img || !newSrc) return;
    if (!originalImgSrcs.has(img)) {
      originalImgSrcs.set(img, img.getAttribute('src') || img.src);
    }
    isInternalMutation = true;
    try {
      img.src = newSrc;
      modifiedElements.add(img);
    } finally {
      isInternalMutation = false;
    }
  }

  function restoreElementStyles(el) {
    if (!el) return;
    isInternalMutation = true;
    try {
      if (originalImgSrcs.has(el)) {
        const origSrc = originalImgSrcs.get(el);
        if (origSrc) el.src = origSrc;
        originalImgSrcs.delete(el);
      }
      const saved = originalInlineStyles.get(el);
      if (saved && el.style) {
        for (const [prop, orig] of Object.entries(saved)) {
          if (orig.value) {
            el.style.setProperty(prop, orig.value, orig.priority || '');
          } else {
            el.style.removeProperty(prop);
          }
        }
        originalInlineStyles.delete(el);
      }
      appliedInlineValues.delete(el);
      modifiedElements.delete(el);
      elementContextMap.delete(el);
      if (el.removeAttribute) {
        el.removeAttribute('data-ar-dm-icon-before');
        el.removeAttribute('data-ar-dm-icon-after');
        el.removeAttribute('data-ar-dm-bg-before');
        el.removeAttribute('data-ar-dm-bg-after');
      }
      drainOwnMutationRecords();
    } finally {
      isInternalMutation = false;
    }
  }

  function restoreAllElements() {
    isInternalMutation = true;
    try {
      for (const el of modifiedElements) {
        if (!el) continue;
        if (originalImgSrcs.has(el)) {
          const origSrc = originalImgSrcs.get(el);
          if (origSrc) el.src = origSrc;
          originalImgSrcs.delete(el);
        }
        const saved = originalInlineStyles.get(el);
        if (saved && el.style) {
          for (const [prop, orig] of Object.entries(saved)) {
            if (orig.value) {
              el.style.setProperty(prop, orig.value, orig.priority || '');
            } else {
              el.style.removeProperty(prop);
            }
          }
        }
        originalInlineStyles.delete(el);
        appliedInlineValues.delete(el);
        elementContextMap.delete(el);
        if (el.removeAttribute) {
          el.removeAttribute('data-ar-dm-icon-before');
          el.removeAttribute('data-ar-dm-icon-after');
          el.removeAttribute('data-ar-dm-bg-before');
          el.removeAttribute('data-ar-dm-bg-after');
        }
      }
      modifiedElements.clear();
      drainOwnMutationRecords();
    } finally {
      isInternalMutation = false;
    }
  }

  // ---- Smart Image / Graphic / Illustration Visibility Probe ----

  function applyGraphicVerdictFilter(el, verdict, dataUri, pseudoAttr = null) {
    if (!el || !currentlyApplied || currentConfig.mode === 'dim') return;
    if (pseudoAttr) {
      if (verdict === 'dark-mono' || verdict === 'alpha-dark' || verdict === 'svg-transformed') {
        el.setAttribute(pseudoAttr, '1');
        modifiedElements.add(el);
      }
      return;
    }
    if (verdict === 'svg-transformed' && dataUri) {
      if (el.tagName === 'IMG') {
        setTrackedImgSrc(el, dataUri);
      } else {
        setTrackedStyle(el, 'background-image', `url("${dataUri}")`);
      }
      return;
    }
    if (verdict === 'dark-mono') {
      setTrackedStyle(el, 'filter', 'invert(1) brightness(1.18)');
    } else if (verdict === 'alpha-dark') {
      setTrackedStyle(el, 'filter', 'brightness(1.18) contrast(1.06)');
    }
  }

  function transformInlineSvgDataUri(src) {
    try {
      const idx = src.indexOf(',');
      if (idx === -1) return null;
      const meta = src.slice(0, idx).toLowerCase();
      let svgText = src.slice(idx + 1);
      svgText = meta.includes('base64') ? atob(svgText) : decodeURIComponent(svgText);
      if (!svgText || svgText.length > 120000 || !svgText.includes('<svg')) return null;

      let transformed = svgText.replace(/mix-blend-mode\s*:\s*(multiply|darken|color-burn)/gi, 'mix-blend-mode: normal');
      let hasColor = false;
      let hasDarkNeutral = false;
      let hasExplicitFill = false;

      const maybeLiftColor = (val) => {
        const trimmed = val.trim();
        const lower = trimmed.toLowerCase();
        if (!trimmed || lower === 'none' || lower.startsWith('url(')) return null;
        if (lower === 'black' || lower === 'currentcolor') {
          hasDarkNeutral = true;
          return '#E8EAED';
        }
        const rgba = parseCssRuleColor(trimmed, null);
        if (!rgba || rgba.a < 0.05) return null;
        const { l, chroma } = rgbToHsl(rgba.r, rgba.g, rgba.b);
        if (chroma >= 0.15) {
          hasColor = true;
          return null;
        }
        if (l < 0.55) {
          hasDarkNeutral = true;
          return rgba.a < 0.99 ? formatRgba(232, 234, 237, Math.min(0.95, rgba.a * 1.25 + 0.12)) : '#E8EAED';
        }
        return null;
      };

      transformed = transformed.replace(/(fill|stroke)\s*=\s*["']([^"']+)["']/gi, (match, attr, val) => {
        if (attr.toLowerCase() === 'fill') hasExplicitFill = true;
        const next = maybeLiftColor(val);
        return next ? `${attr}="${next}"` : match;
      });
      transformed = transformed.replace(/(fill|stroke)\s*:\s*([^;"]+)/gi, (match, prop, val) => {
        if (prop.toLowerCase() === 'fill') hasExplicitFill = true;
        const next = maybeLiftColor(val);
        return next ? `${prop}: ${next}` : match;
      });

      if (!hasColor && !hasExplicitFill && /<(path|circle|rect|polygon|polyline|line|ellipse|text)\b/i.test(transformed)) {
        transformed = transformed.replace(/<svg\b/i, '<svg fill="#E8EAED"');
        hasDarkNeutral = true;
      }

      if (hasDarkNeutral && transformed !== svgText) {
        return {
          kind: 'svg-transformed',
          dataUri: 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(transformed)
        };
      }
      return { kind: analyzeSvgMarkupKind(svgText) };
    } catch {
      return null;
    }
  }

  function analyzeSvgMarkupKind(svgText) {
    if (!svgText || svgText.length > 120000) return 'normal';
    const hexMatches = svgText.match(/#([0-9a-f]{3}|[0-9a-f]{6})\b/gi) || [];
    const rgbMatches = svgText.match(/rgba?\([^)]+\)/gi) || [];
    let hasDark = false;
    let hasLowAlphaDark = false;
    let hasColor = false;
    let hasLight = false;
    const hasMultiply = /mix-blend-mode\s*:\s*(multiply|darken|color-burn)/i.test(svgText);
    const hasLowOpacityAttr = /(?:fill-opacity|stroke-opacity|opacity)\s*[:=]\s*["']?\s*0?\.(0\d|[1-4]\d?)/i.test(svgText);

    const checkColor = (r, g, b, a = 1) => {
      const { l, chroma } = rgbToHsl(r, g, b);
      if (a < 0.55 && l < 0.55) {
        hasLowAlphaDark = true;
      } else if (chroma >= 0.16) {
        hasColor = true;
      } else if (l >= 0.52) {
        hasLight = true;
      } else {
        hasDark = true;
      }
    };

    for (const hex of hexMatches) {
      let h = hex.slice(1);
      if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
      checkColor(parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16));
    }
    for (const rgb of rgbMatches) {
      const p = parseRgba(rgb);
      if (p && p.a >= 0.03) checkColor(p.r, p.g, p.b, p.a);
    }

    if (/\b(red|blue|green|orange|yellow|purple|cyan|pink|gold)\b/i.test(svgText)) hasColor = true;
    if (/\b(white|silver|lightgray|lightgrey)\b/i.test(svgText)) hasLight = true;
    if (/\bblack\b/i.test(svgText)) hasDark = true;

    if (!hasColor && !hasLight && !hasLowAlphaDark) {
      if (hasDark) return 'dark-mono';
      if (/<(path|circle|rect|polygon|polyline|line|ellipse|text)\b/i.test(svgText) && !/fill\s*=\s*["']none["']/i.test(svgText)) {
        return 'dark-mono';
      }
    }
    if (hasLowAlphaDark || (hasLowOpacityAttr && (hasDark || hasColor))) {
      return 'alpha-dark';
    }
    if ((hasDark || hasMultiply) && (hasColor || hasLight)) {
      return 'dark-mixed';
    }
    return 'normal';
  }

  function classifySvgDataUri(src) {
    try {
      const idx = src.indexOf(',');
      if (idx === -1) return 'normal';
      const meta = src.slice(0, idx).toLowerCase();
      let svgText = src.slice(idx + 1);
      svgText = meta.includes('base64') ? atob(svgText) : decodeURIComponent(svgText);
      return analyzeSvgMarkupKind(svgText);
    } catch {
      return 'normal';
    }
  }

  function classifyCanvasPixels(data, cw, ch, origW = 0, origH = 0) {
    const totalPixels = cw * ch;
    let transparentCount = 0;
    let visibleCount = 0;
    let semiAlphaDarkCount = 0;
    let opaqueDarkCount = 0;
    let colorCount = 0;
    let brightNeutralCount = 0;
    let pureWhiteCount = 0;

    for (let i = 0; i < data.length; i += 4) {
      const a = data[i + 3];
      if (a < 6) {
        transparentCount++;
        continue;
      }
      visibleCount++;
      const { l, chroma } = rgbToHsl(data[i], data[i + 1], data[i + 2]);
      const alphaNorm = a / 255;

      if (alphaNorm < 0.72 && l < 0.58) {
        semiAlphaDarkCount++;
      } else if (chroma >= 0.16 && alphaNorm >= 0.45) {
        colorCount++;
      } else if (l * alphaNorm < 0.54) {
        opaqueDarkCount++;
      } else {
        brightNeutralCount++;
        if (l >= 0.93 && chroma < 0.06 && alphaNorm >= 0.9) pureWhiteCount++;
      }
    }

    if (visibleCount === 0) return 'normal';

    const semiRatio = semiAlphaDarkCount / visibleCount;
    const darkRatio = (opaqueDarkCount + semiAlphaDarkCount) / visibleCount;
    const colorRatio = colorCount / visibleCount;
    const brightRatio = brightNeutralCount / visibleCount;
    const whiteRatio = pureWhiteCount / visibleCount;

    const hasTransparency = (transparentCount / totalPixels >= 0.05) || (semiAlphaDarkCount / visibleCount >= 0.12);
    if (!hasTransparency) {
      const isSmallIcon = origW > 0 && origH > 0 && origW <= 180 && origH <= 180;
      if (isSmallIcon && colorRatio < 0.06 && whiteRatio >= 0.35 && darkRatio >= 0.08) {
        const cornerIdx = [0, (cw - 1) * 4, ((ch - 1) * cw) * 4, (totalPixels - 1) * 4];
        let whiteCorners = 0;
        for (const idx of cornerIdx) {
          if (data[idx] > 235 && data[idx + 1] > 235 && data[idx + 2] > 235) whiteCorners++;
        }
        if (whiteCorners >= 3) return 'dark-mono';
      }
      return 'normal';
    }

    if (darkRatio >= 0.72 && colorRatio < 0.10 && brightRatio < 0.20) {
      return 'dark-mono';
    }
    if (semiRatio >= 0.08) {
      return 'alpha-dark';
    }
    return 'normal';
  }

  function probeDrawSourceForGraphicVisibility(source, srcW, srcH) {
    try {
      if (!srcW || !srcH) return null;
      const cw = Math.min(32, Math.max(1, srcW));
      const ch = Math.min(32, Math.max(1, srcH));
      if (!sharedProbeCanvas) {
        sharedProbeCanvas = document.createElement('canvas');
        sharedProbeCtx = sharedProbeCanvas.getContext('2d', { willReadFrequently: true });
      }
      if (!sharedProbeCtx) return null;
      if (sharedProbeCanvas.width !== cw || sharedProbeCanvas.height !== ch) {
        sharedProbeCanvas.width = cw;
        sharedProbeCanvas.height = ch;
      } else {
        sharedProbeCtx.clearRect(0, 0, cw, ch);
      }
      sharedProbeCtx.drawImage(source, 0, 0, cw, ch);
      const data = sharedProbeCtx.getImageData(0, 0, cw, ch).data;
      return classifyCanvasPixels(data, cw, ch, srcW, srcH);
    } catch {
      return null; // CORS-tainted canvas
    }
  }

  function probeRemoteImageUrl(el, url, pseudoAttr = null) {
    if (!url || !/^https?:\/\//i.test(url)) return;
    if (/\.(jpe?g|avif|gif)(\?|#|$)/i.test(url)) return;

    const cached = imgProbeCache.get(url);
    if (cached && cached !== 'pending') {
      applyGraphicVerdictFilter(el, cached.kind, cached.dataUri, pseudoAttr);
      return;
    }
    if (cached === 'pending') {
      let waiters = imgProbeWaiters.get(url);
      if (!waiters) {
        waiters = new Set();
        imgProbeWaiters.set(url, waiters);
      }
      waiters.add({ el, pseudoAttr });
      return;
    }

    if (imgProbeCache.size > 600) imgProbeCache.clear();
    imgProbeCache.set(url, 'pending');
    imgProbeWaiters.set(url, new Set([{ el, pseudoAttr }]));
    try {
      chrome.runtime.sendMessage({ type: 'darkmode-probe-image', url }, (res) => {
        const payload = (!chrome.runtime.lastError && res && res.kind) ? res : { kind: 'normal' };
        imgProbeCache.set(url, payload);
        const waiters = imgProbeWaiters.get(url);
        imgProbeWaiters.delete(url);
        if (waiters) {
          for (const item of waiters) {
            if (item && item.el && item.el.isConnected) {
              applyGraphicVerdictFilter(item.el, payload.kind, payload.dataUri, item.pseudoAttr);
            }
          }
        }
      });
    } catch {
      imgProbeCache.set(url, { kind: 'normal' });
      imgProbeWaiters.delete(url);
    }
  }

  function ensureImageIconVisibility(img, keepText) {
    if (!img || keepText || !currentlyApplied || currentConfig.mode === 'dim') return;
    if (originalImgSrcs.has(img)) return; // Already swapped by us
    const w = img.naturalWidth || img.width || parseFloat(img.getAttribute('width')) || 0;
    const h = img.naturalHeight || img.height || parseFloat(img.getAttribute('height')) || 0;
    const src = img.currentSrc || img.src || '';
    if (!src) return;

    const cached = imgProbeCache.get(src);
    if (cached && cached !== 'pending') {
      applyGraphicVerdictFilter(img, cached.kind, cached.dataUri);
      return;
    }

    // 1. Data-URI SVG (instant, zero CORS - transforms dark paths while keeping vibrant colors intact!)
    if (src.startsWith('data:image/svg+xml')) {
      const payload = transformInlineSvgDataUri(src) || { kind: classifySvgDataUri(src) };
      imgProbeCache.set(src, payload);
      applyGraphicVerdictFilter(img, payload.kind, payload.dataUri);
      return;
    }

    // 2. Fast URL pattern match for known dark monochrome icon assets (zero canvas/network cost!)
    if (isLikelyDarkMonoIconUrl(src)) {
      imgProbeCache.set(src, { kind: 'dark-mono' });
      applyGraphicVerdictFilter(img, 'dark-mono');
      return;
    }

    const isSvgUrl = /\.svg(\?|#|$)/i.test(src);
    // Skip photos, banners, thumbnails, and large raster images (monochrome icons/logos are small or SVG)
    if (!isSvgUrl) {
      if (w === 0 || h === 0 || w > 220 || h > 140) return;
      if (/\.(jpe?g|avif|gif)(\?|#|$)/i.test(src)) return;
    } else if (w > 480 || h > 320) {
      return;
    }

    // 3. Defer canvas pixel probing to idle time so GPU readbacks never stall scrolling or page load
    scheduleIdle(() => {
      if (document.hidden || !img.isConnected || !currentlyApplied || currentConfig.mode === 'dim' || originalImgSrcs.has(img)) return;
      const recheck = imgProbeCache.get(src);
      if (recheck && recheck !== 'pending') {
        applyGraphicVerdictFilter(img, recheck.kind, recheck.dataUri);
        return;
      }
      if (!isSvgUrl && img.complete && img.naturalWidth > 0) {
        const canvasVerdict = probeDrawSourceForGraphicVisibility(img, img.naturalWidth, img.naturalHeight);
        if (canvasVerdict) {
          imgProbeCache.set(src, { kind: canvasVerdict });
          applyGraphicVerdictFilter(img, canvasVerdict);
          return;
        }
      }
      // 4. Cross-origin small PNG / WebP / SVG icon -> probe via background.js (throttled & cached)
      probeRemoteImageUrl(img, src);
    }, 400);
  }

  function isLikelyDarkMonoIconUrl(url) {
    if (!url) return false;
    if (url.startsWith('data:image/svg+xml')) {
      return classifySvgDataUri(url) === 'dark-mono';
    }
    return /(?:_black(?:_|\.)|-black(?:-|\.)|_dark_|_grey\d*|_gray\d*|_gm_grey|_nv[4-9]00|_n[4-9]00|_p[5-9]00|\/black\/|\/dark\/|material\/system_gm\/[^"']*black|icons\/mail\/gm3\/[^"']*(?:nv[4-9]00|n[4-9]00|p[5-9]00|black|grey|gray)|(?:fill|color)=(?:%23|#)?(?:000|111|222|333|202124|3c4043|444746|5f6368|747775))/i.test(url);
  }

  function ensureBgImageGraphicVisibility(el, bgImg, keepText, cs) {
    if (!el || !bgImg || !currentlyApplied || currentConfig.mode === 'dim') return;
    const match = bgImg.match(/url\(\s*["']?([^"')]+)["']?\s*\)/i);
    if (!match || !match[1]) return;
    const url = match[1].trim();
    if (!url) return;

    const w = cs ? parseFloat(cs.width) : NaN;
    const h = cs ? parseFloat(cs.height) : NaN;
    const isSvgUrl = /\.svg(\?|#|$)/i.test(url);
    // Skip large background photos/banners; only probe small icon/logo elements or SVGs
    if (!isSvgUrl && ((!isNaN(w) && w > 220) || (!isNaN(h) && h > 140))) return;
    const isSmallIcon = !isNaN(w) && !isNaN(h) && w > 0 && h > 0 && w <= 48 && h <= 48;

    // Only skip elements with visible direct text (unless it's a tiny icon button with screen-reader text)
    if (!isSmallIcon && el.childNodes.length > 0) {
      let hasDirectText = false;
      for (let i = 0; i < el.childNodes.length; i++) {
        if (el.childNodes[i].nodeType === 3 && el.childNodes[i].nodeValue && el.childNodes[i].nodeValue.trim().length > 0) {
          hasDirectText = true;
          break;
        }
      }
      if (hasDirectText) return;
    }

    if (url.startsWith('data:image/svg+xml')) {
      const payload = transformInlineSvgDataUri(url) || { kind: classifySvgDataUri(url) };
      applyGraphicVerdictFilter(el, payload.kind, payload.dataUri);
      return;
    }

    if (isLikelyDarkMonoIconUrl(url)) {
      applyGraphicVerdictFilter(el, 'dark-mono');
      return;
    }

    if (/^https?:\/\//i.test(url) && (isSvgUrl || isSmallIcon || (!isNaN(w) && w <= 220 && !isNaN(h) && h <= 140))) {
      probeRemoteImageUrl(el, url);
    }
  }

  // ---- Core Element Processor ----

  function getParentContext(el) {
    let p = el.parentElement;
    if (!p && el.parentNode && el.parentNode.host) {
      p = el.parentNode.host;
    }
    while (p) {
      if (elementContextMap.has(p)) {
        return elementContextMap.get(p);
      }
      p = p.parentElement || (p.parentNode && p.parentNode.host) || null;
    }
    return { keepText: false, bgLum: 0.015 };
  }

  function isInteractiveButtonElement(el) {
    const tag = el.tagName;
    if (tag === 'BUTTON' || tag === 'SUMMARY') return true;
    if (tag === 'INPUT') {
      const t = (el.type || '').toLowerCase();
      return t === 'submit' || t === 'button' || t === 'reset';
    }
    const role = el.getAttribute && el.getAttribute('role');
    if (role === 'button' || role === 'tab' || role === 'switch' || role === 'menuitem' || role === 'option') return true;
    if (tag === 'A' && typeof el.className === 'string' && /(?:^|\s|-|_)(?:btn|button|cta)(?:\s|-|_|$)/i.test(el.className)) {
      return true;
    }
    return false;
  }

  const darkenedIframeDocs = new Set();
  const darkenedShadowRoots = new Set();
  const remoteCssRequested = new Set();

  function processSameOriginIframe(iframe, isPureBlack) {
    if (!iframe || !currentlyApplied || currentConfig.mode === 'dim') return;

    const darkenDoc = () => {
      if (!currentlyApplied || currentConfig.mode === 'dim') return;
      try {
        // NEVER touch hidden/0x0 internal JS bootstrap iframes (e.g. Gmail's about:blank loader frames!)
        if ((iframe.offsetWidth || 0) < 40 || (iframe.offsetHeight || 0) < 40) return;
        const doc = iframe.contentDocument;
        if (!doc || !doc.documentElement || doc.readyState !== 'complete') return;
        if (!doc.body || doc.body.childElementCount === 0) return;
        const bgBase = isPureBlack ? '#000000' : '#141519';
        setTrackedStyle(iframe, 'background-color', bgBase);
        setTrackedStyle(iframe, 'color-scheme', 'dark');
        darkenedIframeDocs.add(doc);
        setOrRemoveStyleInDoc(doc, BASE_STYLE_ID, buildBaseCss(currentConfig));
        syncStylesheetOverrides(doc, isPureBlack);
        attachRootObserver(doc.documentElement);
        queueSubtree(doc.body, false);
        scheduleFlush();
      } catch {
        // Cross-origin iframe (handled by its own darkmode.js instance)
      }
    };

    if (!iframe.__arDmLoadBound) {
      iframe.__arDmLoadBound = true;
      iframe.addEventListener('load', darkenDoc);
    }
    darkenDoc();
  }

  function processElement(el, isAmoled, forceReeval = false) {
    if (!el || el.nodeType !== 1 || el.id === TOAST_ID || el.id === OVERLAY_ID) return;
    const tag = el.tagName;
    if (SKIP_TAGS.has(tag)) return;

    // Handle same-origin / srcdoc / about:blank email viewer iframes outside Phase 1 reads!
    if (tag === 'IFRAME') {
      if (pendingIframes) {
        pendingIframes.push(el);
      } else {
        processSameOriginIframe(el, isAmoled);
      }
      return;
    }

    // Never touch video/embed/object/picture directly
    if (tag === 'VIDEO' || tag === 'EMBED' || tag === 'OBJECT' || tag === 'PICTURE') {
      return;
    }

    // Fast skip for already-darkened unchanged elements on SPA navigation rescans,
    // UNLESS a lazy stylesheet/class/var later gave this element a bright white background!
    if (!forceReeval && originalInlineStyles.has(el)) {
      if (el.shadowRoot && !observedRoots.has(el.shadowRoot)) {
        attachRootObserver(el.shadowRoot);
        queueSubtree(el.shadowRoot, false);
      }
      const prevApplied = appliedInlineValues.get(el);
      const hasOurBg = Boolean(prevApplied && prevApplied.has('background-color'));
      if (hasOurBg) {
        return;
      }
      let lateBrightBg = false;
      try {
        const curCs = getComputedStyle(el);
        if (curCs && isBrightNeutralBg(curCs.backgroundColor)) {
          lateBrightBg = true;
        }
      } catch {}
      if (!lateBrightBg) {
        return;
      }
    }

    // Only probe tiny icon-sized canvases during idle time (avoid GPU readback stalls on charts/maps/WebGL)
    if (tag === 'CANVAS') {
      const cw = el.width || 0;
      const ch = el.height || 0;
      if (cw > 0 && cw <= 96 && ch > 0 && ch <= 96) {
        scheduleIdle(() => {
          if (document.hidden || !el.isConnected || !currentlyApplied || currentConfig.mode === 'dim') return;
          const verdict = probeDrawSourceForGraphicVisibility(el, cw, ch);
          if (verdict && verdict !== 'normal') {
            applyGraphicVerdictFilter(el, verdict);
          }
        }, 400);
      }
      return;
    }

    // Flicker-free re-evaluation: restore ONLY this element synchronously right before
    // reading getComputedStyle and re-applying, so no unpainted white frame ever appears.
    if (forceReeval && originalInlineStyles.has(el)) {
      restoreElementStyles(el);
    }

    const parentCtx = getParentContext(el);

    if (tag === 'IMG') {
      // Neutralize multiply/darken blend modes on images so graphics never vanish into pure black!
      try {
        const ics = getComputedStyle(el);
        if (ics && (ics.mixBlendMode === 'multiply' || ics.mixBlendMode === 'darken' || ics.mixBlendMode === 'color-burn')) {
          setTrackedStyle(el, 'mix-blend-mode', 'normal');
        }
      } catch {}

      const handleImg = () => {
        const preserveDarkImg = Boolean(parentCtx.keepText && parentCtx.bgLum > 0.18);
        ensureImageIconVisibility(el, preserveDarkImg);
        // Optional gentle dimming ONLY for large photos if user enabled dimImages
        if (currentConfig.dimImages && !preserveDarkImg) {
          const w = el.naturalWidth || el.width || 0;
          const h = el.naturalHeight || el.height || 0;
          if (w > 220 && h > 120 && !originalInlineStyles.has(el)) {
            setTrackedStyle(el, 'filter', 'brightness(0.92)');
          }
        }
      };
      if (el.complete) {
        handleImg();
      } else {
        el.addEventListener('load', handleImg, { once: true });
      }
      return;
    }

    let cs;
    try {
      cs = getComputedStyle(el);
    } catch {
      return;
    }
    if (!cs) return;

    // Neutralize darken/multiply blend modes designed for white backgrounds (they multiply with #000000 -> invisible!)
    if (cs.mixBlendMode === 'multiply' || cs.mixBlendMode === 'darken' || cs.mixBlendMode === 'color-burn') {
      setTrackedStyle(el, 'mix-blend-mode', 'normal');
    }

    const lowerTag = tag.toLowerCase();

    // Helper for SVG fill / stroke / stop-color visibility
    // Handles dark fills, low fill-opacity, element opacity, and tinted semi-transparent shapes!
    const elemOpacity = parseFloat(cs.opacity);
    const effElemOpacity = isNaN(elemOpacity) ? 1 : elemOpacity;

    const transformSvgPaint = (paintStr, opacityStr, prop, opacityProp) => {
      if (!paintStr || paintStr === 'none' || paintStr.startsWith('url(')) return;
      const rgba = parseRgba(paintStr);
      if (!rgba || rgba.a < 0.02) return;
      const paintOp = parseFloat(opacityStr);
      const effectiveOp = isNaN(paintOp) ? 1 : paintOp;
      const combinedAlpha = rgba.a * effectiveOp * effElemOpacity;
      const { l, chroma } = rgbToHsl(rgba.r, rgba.g, rgba.b);

      // Semi-transparent dark/slate vector shape (EVEN if slightly blue/tinted, e.g. rgba(15,35,65,0.14)!)
      // On white this looks like crisp light gray (#dadce0), on #000000 it vanishes -> lift cleanly!
      if (combinedAlpha < 0.48 && l < 0.58) {
        const boostedAlpha = Math.min(0.68, combinedAlpha * 2.7 + 0.18);
        setTrackedStyle(el, prop, formatRgba(220, 226, 236, Math.min(1, rgba.a < 0.9 ? boostedAlpha : 1)));
        if (opacityProp && !isNaN(paintOp) && paintOp < 0.48) {
          setTrackedStyle(el, opacityProp, String(Number(boostedAlpha.toFixed(2))));
        }
        if (effElemOpacity < 0.48 && effElemOpacity > 0.02) {
          setTrackedStyle(el, 'opacity', String(Number(boostedAlpha.toFixed(2))));
        }
        return;
      }

      // Opaque colored vector shape -> preserve 100% actual color! Only lift very dark saturated tones slightly
      if (chroma >= 0.16) {
        if (l < 0.36) {
          const next = transformForegroundColor(rgba, false, parentCtx.bgLum, true);
          if (next) setTrackedStyle(el, prop, next);
        }
        return;
      }

      // Opaque dark neutral gray vector shape (#000, #202124, #3c4043) -> crisp light gray/white
      if (l < 0.54) {
        const next = transformForegroundColor({ r: rgba.r, g: rgba.g, b: rgba.b, a: rgba.a }, false, parentCtx.bgLum, true);
        if (next) {
          setTrackedStyle(el, prop, next);
        }
      }
    };

    // Handle SVG elements & shapes cleanly:
    // Dark monochrome SVGs become crisp light; colored SVGs and semi-transparent illustrations stay 100% visible!
    if (SVG_SHAPE_TAGS.has(lowerTag)) {
      const preserveDarkSvg = Boolean(parentCtx.keepText && parentCtx.bgLum > 0.18);
      if (lowerTag === 'stop') {
        if (!preserveDarkSvg) {
          transformSvgPaint(cs.stopColor, cs.stopOpacity, 'stop-color', 'stop-opacity');
        }
        return;
      }
      if (lowerTag === 'svg') {
        let svgKeepText = preserveDarkSvg;
        // Only treat SMALL icons (<= 48px) with a genuinely VISIBLE opaque bright backdrop + dark glyph as self-contained badges.
        // Guard against invisible bounding boxes like <rect fill="white" fill-opacity="0"/> or opacity="0"!
        if (!svgKeepText) {
          const sw = parseFloat(cs.width) || parseFloat(el.getAttribute('width')) || 0;
          const sh = parseFloat(cs.height) || parseFloat(el.getAttribute('height')) || 0;
          if (sw > 0 && sw <= 48 && sh > 0 && sh <= 48) {
            const shapes = el.querySelectorAll('rect, circle, ellipse, path, polygon');
            let hasBrightBackdrop = false;
            let hasDarkGlyph = false;
            for (let i = 0; i < shapes.length && i < 16; i++) {
              const scs = getComputedStyle(shapes[i]);
              if (scs.display === 'none' || scs.visibility === 'hidden') continue;
              const f = parseRgba(scs.fill);
              if (!f) continue;
              const fOp = parseFloat(scs.fillOpacity);
              const eOp = parseFloat(scs.opacity);
              const effAlpha = f.a * (isNaN(fOp) ? 1 : fOp) * (isNaN(eOp) ? 1 : eOp);
              if (effAlpha < 0.6) continue;
              const hsl = rgbToHsl(f.r, f.g, f.b);
              if (hsl.l > 0.88 && hsl.chroma < 0.10) hasBrightBackdrop = true;
              else if (hsl.l < 0.25 && hsl.chroma < 0.15) hasDarkGlyph = true;
            }
            if (hasBrightBackdrop && hasDarkGlyph) {
              svgKeepText = true;
            }
          }
        }
        const svgCtx = { keepText: svgKeepText, bgLum: svgKeepText ? Math.max(parentCtx.bgLum, 0.85) : parentCtx.bgLum };
        elementContextMap.set(el, svgCtx);

        if (!svgKeepText) {
          const cRgba = parseRgba(cs.color);
          const nextC = transformForegroundColor(cRgba, false, parentCtx.bgLum, true);
          if (nextC) setTrackedStyle(el, 'color', nextC);
          const fillAttr = (el.getAttribute('fill') || '').trim().toLowerCase();
          const strokeAttr = (el.getAttribute('stroke') || '').trim().toLowerCase();
          if (fillAttr !== 'currentcolor') {
            transformSvgPaint(cs.fill, cs.fillOpacity, 'fill', 'fill-opacity');
          }
          if (strokeAttr !== 'currentcolor') {
            transformSvgPaint(cs.stroke, cs.strokeOpacity, 'stroke', 'stroke-opacity');
          }
        }
        return;
      }

      elementContextMap.set(el, parentCtx);
      if (!preserveDarkSvg) {
        const fillAttr = (el.getAttribute('fill') || '').trim().toLowerCase();
        const strokeAttr = (el.getAttribute('stroke') || '').trim().toLowerCase();
        // Preserve currentColor inheritance on child SVG shapes so hover/active CSS states keep working
        if (fillAttr !== 'currentcolor') {
          transformSvgPaint(cs.fill, cs.fillOpacity, 'fill', 'fill-opacity');
        }
        if (strokeAttr !== 'currentcolor') {
          transformSvgPaint(cs.stroke, cs.strokeOpacity, 'stroke', 'stroke-opacity');
        }
      }
      return;
    }

    let myKeepText = parentCtx.keepText;
    let myBgLum = parentCtx.bgLum;

    // Detect CSS mask-image icons (background-color is actually the icon ink color!)
    // Only treat small icon-sized elements with url() masks as mask icons so large cards using
    // -webkit-mask-image: radial-gradient(...) for rounded-corner clipping are NOT skipped!
    const rawMask = (cs.maskImage && cs.maskImage !== 'none') ? cs.maskImage : ((cs.webkitMaskImage && cs.webkitMaskImage !== 'none') ? cs.webkitMaskImage : '');
    const bgRgba = parseRgba(cs.backgroundColor);
    const hasMaskIcon = Boolean(rawMask && /url\(/i.test(rawMask) && (() => {
      const mw = parseFloat(cs.width);
      const mh = parseFloat(cs.height);
      return (isNaN(mw) || mw <= 72) && (isNaN(mh) || mh <= 72);
    })());

    if (hasMaskIcon) {
      if (bgRgba && bgRgba.a >= 0.05) {
        const nextIconColor = transformForegroundColor(bgRgba, parentCtx.keepText, parentCtx.bgLum, true);
        if (nextIconColor) setTrackedStyle(el, 'background-color', nextIconColor);
      }
      elementContextMap.set(el, parentCtx);
      return;
    }

    // Check background-image (photo vs gradient; handle combined url() + gradient() layers too)
    const isBtn = isInteractiveButtonElement(el);
    const bgImg = cs.backgroundImage;
    const hasPhotoBg = bgImg && bgImg !== 'none' && /url\(/i.test(bgImg);
    const hasGradientBg = bgImg && bgImg !== 'none' && bgImg.includes('gradient(');

    if (hasPhotoBg && !hasGradientBg) {
      // Element has a background image/pattern: probe graphic illustrations
      ensureBgImageGraphicVisibility(el, bgImg, false, cs);
    }
    if (hasGradientBg) {
      const gradRes = transformGradientBackground(bgImg, isAmoled, isBtn);
      if (gradRes) {
        if (gradRes.css) {
          setTrackedStyle(el, 'background-image', gradRes.css);
          myKeepText = Boolean(gradRes.keepText);
          myBgLum = typeof gradRes.bgLum === 'number' ? gradRes.bgLum : (isAmoled ? 0.011 : 0.02);
        } else if (gradRes.keepText) {
          myKeepText = true;
          if (typeof gradRes.bgLum === 'number') myBgLum = gradRes.bgLum;
        }
      }
    }

    // Transform background-color if present
    let flattenedLightSurface = false;
    let appliedSolidDarkBtnRing = false;

    if (bgRgba && bgRgba.a >= 0.08) {
      const bgRes = transformBackgroundColor(bgRgba, isAmoled, isBtn);
      if (bgRes.changed && bgRes.css) {
        setTrackedStyle(el, 'background-color', bgRes.css);
        myKeepText = false;
        if (bgRes.bgLum !== null) {
          myBgLum = bgRes.bgLum;
          if (bgRes.bgLum <= 0.012) flattenedLightSurface = true;
        }
      } else if (bgRes.keepText) {
        myKeepText = true;
        if (bgRes.bgLum !== null) myBgLum = bgRes.bgLum;
        // Keep solid black/very-dark CTA buttons clearly visible against dark surfaces
        // Use inset box-shadow ring so border:none buttons still get a crisp visible edge!
        if (isBtn && bgRes.bgLum !== null && bgRes.bgLum < 0.025) {
          const { chroma } = rgbToHsl(bgRgba.r, bgRgba.g, bgRgba.b);
          if (chroma < 0.10) {
            setTrackedStyle(el, 'background-color', isAmoled ? '#1c1e26' : '#262934');
            myBgLum = 0.015;
            appliedSolidDarkBtnRing = true;
            const ringShadow = (cs.boxShadow && cs.boxShadow !== 'none')
              ? `${cs.boxShadow}, inset 0 0 0 1px rgba(255, 255, 255, 0.24)`
              : 'inset 0 0 0 1px rgba(255, 255, 255, 0.24)';
            setTrackedStyle(el, 'box-shadow', ringShadow);
            if (cs.borderTopWidth !== '0px' && cs.borderTopStyle !== 'none') {
              setTrackedStyle(el, 'border-top-color', 'rgba(255, 255, 255, 0.24)');
            }
            if (cs.borderRightWidth !== '0px' && cs.borderRightStyle !== 'none') {
              setTrackedStyle(el, 'border-right-color', 'rgba(255, 255, 255, 0.24)');
            }
            if (cs.borderBottomWidth !== '0px' && cs.borderBottomStyle !== 'none') {
              setTrackedStyle(el, 'border-bottom-color', 'rgba(255, 255, 255, 0.24)');
            }
            if (cs.borderLeftWidth !== '0px' && cs.borderLeftStyle !== 'none') {
              setTrackedStyle(el, 'border-left-color', 'rgba(255, 255, 255, 0.24)');
            }
          }
        }
      }
    }

    // Store resolved context for descendants
    elementContextMap.set(el, { keepText: myKeepText, bgLum: myBgLum });

    // Transform text color (also override -webkit-text-fill-color when set to a dark color!)
    const isIconOnlyBtn = isBtn && el.childElementCount > 0 && !el.textContent.trim();
    const colorRgba = parseRgba(cs.color);
    const nextColor = transformForegroundColor(colorRgba, myKeepText, myBgLum, isIconOnlyBtn);
    if (nextColor) {
      setTrackedStyle(el, 'color', nextColor);
    }
    if (cs.webkitTextFillColor && cs.webkitTextFillColor !== cs.color) {
      const fillRgba = parseRgba(cs.webkitTextFillColor);
      const nextFillColor = transformForegroundColor(fillRgba, myKeepText, myBgLum, isIconOnlyBtn);
      if (nextFillColor) {
        setTrackedStyle(el, '-webkit-text-fill-color', nextFillColor);
      }
    } else if (nextColor && cs.webkitTextFillColor) {
      const fillRgba = parseRgba(cs.webkitTextFillColor);
      if (fillRgba && fillRgba.a >= 0.05) {
        const { l } = rgbToHsl(fillRgba.r, fillRgba.g, fillRgba.b);
        if (l < 0.55) {
          setTrackedStyle(el, '-webkit-text-fill-color', nextColor);
        }
      }
    }

    // Transform visible borders
    let hasVisibleBorder = false;
    if (cs.borderTopWidth && cs.borderTopWidth !== '0px' && cs.borderTopStyle !== 'none') {
      hasVisibleBorder = true;
      const next = transformBorderColor(parseRgba(cs.borderTopColor), myKeepText);
      if (next) setTrackedStyle(el, 'border-top-color', next);
    }
    if (cs.borderRightWidth && cs.borderRightWidth !== '0px' && cs.borderRightStyle !== 'none') {
      hasVisibleBorder = true;
      const next = transformBorderColor(parseRgba(cs.borderRightColor), myKeepText);
      if (next) setTrackedStyle(el, 'border-right-color', next);
    }
    if (cs.borderBottomWidth && cs.borderBottomWidth !== '0px' && cs.borderBottomStyle !== 'none') {
      hasVisibleBorder = true;
      const next = transformBorderColor(parseRgba(cs.borderBottomColor), myKeepText);
      if (next) setTrackedStyle(el, 'border-bottom-color', next);
    }
    if (cs.borderLeftWidth && cs.borderLeftWidth !== '0px' && cs.borderLeftStyle !== 'none') {
      hasVisibleBorder = true;
      const next = transformBorderColor(parseRgba(cs.borderLeftColor), myKeepText);
      if (next) setTrackedStyle(el, 'border-left-color', next);
    }
    if (cs.outlineWidth && cs.outlineWidth !== '0px' && cs.outlineStyle !== 'none') {
      const next = transformBorderColor(parseRgba(cs.outlineColor), myKeepText);
      if (next) setTrackedStyle(el, 'outline-color', next);
    }

    // Clean harsh white glow shadows & keep elevated shadow-only buttons/menus/cards visible on pure black
    if (!appliedSolidDarkBtnRing && cs.boxShadow && cs.boxShadow !== 'none') {
      const role = el.getAttribute ? el.getAttribute('role') : null;
      const isElevatedUi = isBtn || role === 'menu' || role === 'listbox' || role === 'dialog' || role === 'tooltip';
      const needsEdgeRing = Boolean(flattenedLightSurface && !hasVisibleBorder && (isElevatedUi || cs.position === 'fixed' || cs.position === 'absolute'));
      const nextShadow = transformBoxShadow(cs.boxShadow, needsEdgeRing);
      if (nextShadow) setTrackedStyle(el, 'box-shadow', nextShadow);
    }

    // Unified single-pass ::before / ::after inspection (never calls getComputedStyle(el, pseudo) twice,
    // and skips non-positioned layout divs to avoid heavy Blink pseudo-element style overhead)
    const isPositioned = cs.position === 'relative' || cs.position === 'absolute' || cs.position === 'fixed' || cs.position === 'sticky';
    const wantBackdropCheck = isPositioned && (tag === 'DIV' || tag === 'A' || tag === 'ARTICLE' || tag === 'SECTION' || tag === 'LI' || tag === 'BUTTON' || tag === 'SPAN' || tag === 'HEADER' || tag === 'MAIN' || tag.includes('-'));
    let wantIconCheck = false;
    if (!myKeepText || myBgLum <= 0.18) {
      if (isBtn || tag === 'I' || tag === 'SPAN' || tag === 'A') {
        wantIconCheck = true;
      } else if (tag === 'DIV' || tag === 'TD') {
        const role = el.getAttribute ? el.getAttribute('role') : null;
        if (role === 'checkbox' || role === 'button') {
          wantIconCheck = true;
        } else {
          const w = parseFloat(cs.width);
          const h = parseFloat(cs.height);
          if (!isNaN(w) && w > 0 && w <= 48 && !isNaN(h) && h > 0 && h <= 48) {
            wantIconCheck = true;
          }
        }
      }
    }

    if (wantBackdropCheck || wantIconCheck) {
      const inspectPseudo = (pseudoName, bgAttr, iconAttr) => {
        try {
          const pcs = getComputedStyle(el, pseudoName);
          if (!pcs || pcs.content === 'none' || pcs.content === 'normal') return;

          if (wantBackdropCheck && isBrightNeutralBg(pcs.backgroundColor)) {
            const pw = parseFloat(pcs.width) || 0;
            const ph = parseFloat(pcs.height) || 0;
            if (pw >= 60 || ph >= 40 || pcs.position === 'absolute') {
              setTrackedAttr(el, bgAttr);
            }
          }

          if (!wantIconCheck || /invert\(/i.test(pcs.filter || '')) return;

          const pBgImg = pcs.backgroundImage || '';
          const pMask = pcs.maskImage || pcs.webkitMaskImage || '';
          // 1. Dark monochrome url() icon in ::before/::after
          if (pBgImg && /url\(/i.test(pBgImg)) {
            const m = pBgImg.match(/url\(\s*["']?([^"')]+)["']?\s*\)/i);
            if (m && m[1]) {
              const pUrl = m[1].trim();
              if (isLikelyDarkMonoIconUrl(pUrl)) {
                setTrackedAttr(el, iconAttr);
                return;
              }
              if (/^https?:\/\//i.test(pUrl)) {
                probeRemoteImageUrl(el, pUrl, iconAttr);
                return;
              }
            }
          }
          // 2. Dark CSS mask-image icon in ::before/::after
          if (pMask && pMask !== 'none') {
            const pBg = parseRgba(pcs.backgroundColor);
            if (pBg && pBg.a >= 0.1) {
              const { l, chroma } = rgbToHsl(pBg.r, pBg.g, pBg.b);
              if (chroma < 0.14 && l < 0.45) {
                setTrackedAttr(el, iconAttr);
                return;
              }
            }
          }
          // 3. Zero-size CSS border-triangle caret
          if (pcs.width === '0px' && pcs.height === '0px') {
            const sides = [pcs.borderTopColor, pcs.borderRightColor, pcs.borderBottomColor, pcs.borderLeftColor];
            const widths = [pcs.borderTopWidth, pcs.borderRightWidth, pcs.borderBottomWidth, pcs.borderLeftWidth];
            for (let s = 0; s < 4; s++) {
              if (widths[s] && widths[s] !== '0px') {
                const br = parseRgba(sides[s]);
                if (br && br.a >= 0.4) {
                  const { l, chroma } = rgbToHsl(br.r, br.g, br.b);
                  if (chroma < 0.14 && l < 0.42) {
                    setTrackedAttr(el, iconAttr);
                    return;
                  }
                }
              }
            }
          }
        } catch {}
      };
      inspectPseudo('::before', 'data-ar-dm-bg-before', 'data-ar-dm-icon-before');
      inspectPseudo('::after', 'data-ar-dm-bg-after', 'data-ar-dm-icon-after');
    }

    // Walk & mirror open Shadow DOM (including adoptedStyleSheets) if present
    if (el.shadowRoot) {
      if (!darkenedShadowRoots.has(el.shadowRoot)) {
        darkenedShadowRoots.add(el.shadowRoot);
        syncStylesheetOverrides(el.shadowRoot, isAmoled);
      }
      attachRootObserver(el.shadowRoot);
      queueSubtree(el.shadowRoot, false);
    }
  }

  function queueElement(el, forceReeval = false) {
    if (!el || el.nodeType !== 1 || el.id === TOAST_ID || el.id === OVERLAY_ID || SKIP_TAGS.has(el.tagName)) return;
    const prev = pendingElements.get(el);
    pendingElements.set(el, Boolean(prev || forceReeval));
  }

  function queueSubtree(root, forceReeval = false, maxNodes = 0) {
    if (!root) return;
    let count = 0;
    if (root.nodeType === 1) {
      queueElement(root, forceReeval);
      count++;
    }
    try {
      const ownerDoc = root.ownerDocument || document;
      const walker = ownerDoc.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
      let node = walker.nextNode();
      while (node) {
        if (!SKIP_TAGS.has(node.tagName)) {
          queueElement(node, forceReeval);
          count++;
          if (maxNodes > 0 && count >= maxNodes) break;
        }
        node = walker.nextNode();
      }
    } catch {
      // Ignore detached nodes
    }
    scheduleFlush();
  }

  function flushPendingQueue(syncLimit = 0) {
    if (!currentlyApplied || currentConfig.mode === 'dim') {
      pendingElements.clear();
      pendingClassChecks.clear();
      return;
    }
    if (document.hidden) {
      if (pendingElements.size > 0 || pendingClassChecks.size > 0) {
        needsRescanOnVisible = true;
      }
      return;
    }
    const isPureBlack = currentConfig.mode !== 'charcoal';
    const isInitialPaint = syncLimit > 0;
    // Strict frame-budget caps:
    // - While actively scrolling: tiny 4ms budget (max 80 nodes) so 60/120fps scrolling never drops frames
    // - Normal rAF: 8ms budget (max 250 nodes)
    // - Initial page reveal: 14ms budget (max 600 nodes)
    const maxBatch = isInitialPaint ? Math.min(syncLimit, 600) : (isScrolling ? 80 : 250);
    const deadline = performance.now() + (isInitialPaint ? 14 : (isScrolling ? 4 : 8));

    // Step 1: Process any deferred class-toggle brightness checks in pure Read phase (no DOM writes yet!)
    if (pendingClassChecks.size > 0) {
      let checked = 0;
      for (const node of pendingClassChecks) {
        pendingClassChecks.delete(node);
        if (!node || !node.isConnected) continue;
        try {
          const ncs = getComputedStyle(node);
          if (ncs && isBrightNeutralBg(ncs.backgroundColor)) {
            pendingElements.set(node, true);
          }
        } catch {}
        checked++;
        if (checked >= 40 || performance.now() >= deadline) break;
      }
    }

    // Step 2: Pull ONE clean batch so Read and Write NEVER interleave within the same frame (zero layout thrashing!)
    // Cap forceReeval elements per frame to 48 so every restored element is guaranteed to be re-darkened in the same frame!
    const chunk = [];
    let forceCount = 0;
    for (const [el, forceReeval] of pendingElements) {
      if (forceReeval && forceCount >= 48) continue;
      pendingElements.delete(el);
      if (!el.isConnected) continue;
      if (!forceReeval && originalInlineStyles.has(el)) {
        if (el.shadowRoot && !observedRoots.has(el.shadowRoot)) {
          attachRootObserver(el.shadowRoot);
          queueSubtree(el.shadowRoot, false);
        }
        continue;
      }
      if (forceReeval) forceCount++;
      chunk.push([el, forceReeval]);
      if (chunk.length >= maxBatch) break;
    }

    if (chunk.length > 0) {
      // Phase 0: Restore ONLY elements in this batch that actually need re-evaluation (guarded so our own restore never re-triggers MutationObserver!)
      let didRestoreAny = false;
      isInternalMutation = true;
      try {
        for (let i = 0; i < chunk.length; i++) {
          const [el, forceReeval] = chunk[i];
          if (forceReeval && originalInlineStyles.has(el)) {
            restoreElementStyles(el);
            didRestoreAny = true;
          }
        }
        if (didRestoreAny) {
          drainOwnMutationRecords();
        }
      } finally {
        isInternalMutation = false;
      }

      // Phase 1: Pure reads (getComputedStyle) with ALL style & attribute writes buffered
      const writes = [];
      const attrWrites = [];
      const iframes = [];
      batchWrites = writes;
      batchAttrWrites = attrWrites;
      pendingIframes = iframes;
      try {
        for (let i = 0; i < chunk.length; i++) {
          try {
            processElement(chunk[i][0], isPureBlack, chunk[i][1]);
          } catch {}
          // Never abort early if remaining items include forceReeval elements already restored in Phase 0!
          if (forceCount === 0 && i > 0 && (i & 31) === 0 && performance.now() >= deadline) {
            for (let j = i + 1; j < chunk.length; j++) {
              pendingElements.set(chunk[j][0], chunk[j][1]);
            }
            break;
          }
        }
      } finally {
        batchWrites = null;
        batchAttrWrites = null;
        pendingIframes = null;
      }

      // Phase 2: Apply ALL inline style & attribute writes atomically in a single write pass
      if (writes.length > 0 || attrWrites.length > 0) {
        isInternalMutation = true;
        try {
          for (let i = 0; i < writes.length; i += 3) {
            const targetEl = writes[i];
            const propName = writes[i + 1];
            targetEl.style.setProperty(propName, writes[i + 2], 'important');
            recordAppliedStyle(targetEl, propName, targetEl.style.getPropertyValue(propName));
            markStyledThisFrame(targetEl);
          }
          for (let i = 0; i < attrWrites.length; i += 2) {
            attrWrites[i].setAttribute(attrWrites[i + 1], '1');
          }
          drainOwnMutationRecords();
        } finally {
          isInternalMutation = false;
        }
      }

      // Phase 3: Handle any discovered same-origin iframes outside the read pass
      for (let i = 0; i < iframes.length; i++) {
        try {
          processSameOriginIframe(iframes[i], isPureBlack);
        } catch {}
      }
    }

    schedulePruneDisconnected();

    if (pendingElements.size > 0 || pendingClassChecks.size > 0) {
      scheduleFlush();
    }
  }

  function scheduleFlush() {
    if (rafHandle || flushThrottleTimer) return;
    const now = performance.now();
    // If the page is emitting continuous mutations, back off from 60fps rAF to ~12fps so CPU & GPU stay cool
    if (now - lastFlushEndedAt < 60) {
      consecutiveFlushFrames++;
    } else {
      consecutiveFlushFrames = 0;
    }

    if (consecutiveFlushFrames >= 8) {
      flushThrottleTimer = setTimeout(() => {
        flushThrottleTimer = 0;
        flushPendingQueue(0);
        lastFlushEndedAt = performance.now();
      }, 85);
      return;
    }

    rafHandle = requestAnimationFrame(() => {
      rafHandle = 0;
      flushPendingQueue(0);
      lastFlushEndedAt = performance.now();
    });
  }

  // Flicker-free page scan: by default (forceReeval = false) only processes NEW/unprocessed elements
  // so already-darkened inbox chrome & containers never flash white on route changes!
  function rescanPage(immediateSync = false, forceReeval = false) {
    if (!currentlyApplied || currentConfig.mode === 'dim') return;
    const root = document.body || document.documentElement;
    if (!root) return;
    queueSubtree(root, forceReeval);
    if (immediateSync && !isScrolling) {
      flushPendingQueue(600);
    }
  }

  function scheduleDebouncedRescan(delayMs = 250, forceReeval = false) {
    if (!currentlyApplied || currentConfig.mode === 'dim') return;
    if (rescanDebounceTimer) clearTimeout(rescanDebounceTimer);
    // Universal cooldown: never run full-document stylesheet + body rescans more than once per 1.5s
    const sinceLast = performance.now() - lastDebouncedRescanAt;
    const effectiveDelay = sinceLast < 1500 ? Math.max(delayMs, 1500 - sinceLast) : Math.max(delayMs, 220);
    rescanDebounceTimer = setTimeout(() => {
      rescanDebounceTimer = 0;
      lastDebouncedRescanAt = performance.now();
      syncStylesheetOverrides(document, currentConfig.mode !== 'charcoal');
      rescanPage(false, forceReeval);
    }, effectiveDelay);
  }

  function triggerNavigationRescan() {
    if (!currentlyApplied || currentConfig.mode === 'dim') return;
    const now = performance.now();
    if (now - lastNavRescanAt < 150) return;
    lastNavRescanAt = now;
    clearSettleTimers();
    syncStylesheetOverrides(document, currentConfig.mode !== 'charcoal');
    // Use forceReeval = false and rAF batching so already-dark chrome never flashes or blocks main thread
    rescanPage(false, false);
    settleTimers.push(setTimeout(() => rescanPage(false, false), 350));
  }

  // ---- Head Stylesheet Observer (catches CSS-in-JS & lazy route CSS chunks) ----

  function watchStylesheetLinks(root) {
    if (!root) return;
    const links = root.querySelectorAll ? root.querySelectorAll('link[rel="stylesheet"]') : [];
    for (const link of links) {
      if (!link.__arDmLoadBound) {
        link.__arDmLoadBound = true;
        link.addEventListener('load', () => scheduleDebouncedRescan(120, false), { once: true });
      }
    }
  }

  function attachHeadObserver() {
    if (headObserver) return;
    const target = document.head || document.documentElement;
    if (!target) return;

    watchStylesheetLinks(target);

    headObserver = new MutationObserver((mutations) => {
      if (isInternalMutation || !currentlyApplied || currentConfig.mode === 'dim') return;
      if (document.hidden) {
        needsSheetSyncOnVisible = true;
        return;
      }
      let stylesheetChanged = false;
      for (const m of mutations) {
        if (m.type === 'childList') {
          for (const node of m.addedNodes) {
            if (node.nodeType !== 1) continue;
            if (node.id === BASE_STYLE_ID || node.id === FILTER_STYLE_ID || node.id === SHEET_STYLE_ID || node.hasAttribute('data-ar-dm-remote-sheet')) continue;
            if (node.tagName === 'STYLE') {
              stylesheetChanged = true;
            } else if (node.tagName === 'LINK' && /stylesheet/i.test(node.rel || '')) {
              stylesheetChanged = true;
              if (!node.__arDmLoadBound) {
                node.__arDmLoadBound = true;
                node.addEventListener('load', () => scheduleDebouncedRescan(120, false), { once: true });
              }
            }
          }
        } else if (m.type === 'characterData') {
          const parent = m.target && m.target.parentNode;
          if (parent && parent.tagName === 'STYLE' && parent.id !== BASE_STYLE_ID && parent.id !== FILTER_STYLE_ID && parent.id !== SHEET_STYLE_ID && !parent.hasAttribute('data-ar-dm-remote-sheet')) {
            if (parent.sheet) sheetRuleCache.delete(parent.sheet);
            stylesheetChanged = true;
          }
        }
      }
      if (stylesheetChanged) {
        // Mirror new CSS rules via cached syncStylesheetOverrides without stripping & re-walking the entire DOM!
        scheduleDebouncedRescan(120, false);
      }
    });

    headObserver.observe(target, {
      childList: true,
      subtree: true,
      characterData: true
    });
  }

  // ---- MutationObserver for Dynamic SPAs, Modals, Dropdowns, Infinite Scroll ----

  function attachRootObserver(root) {
    if (!root || observedRoots.has(root)) return;
    observedRoots.add(root);

    const observer = new MutationObserver((mutations) => {
      if (isInternalMutation || !currentlyApplied || currentConfig.mode === 'dim') return;

      // Pause DOM mutation processing in background tabs to prevent battery drain & CPU wakeups
      if (document.hidden) {
        needsRescanOnVisible = true;
        return;
      }

      // Detect SPA route changes even when history.pushState ran in the page's MAIN world
      if (isTopFrame && location.href !== lastUrl) {
        lastUrl = location.href;
        handleUrlChanged();
      }

      let addedAny = false;
      for (const m of mutations) {
        if (m.type === 'childList') {
          for (const node of m.addedNodes) {
            if (node.nodeType !== 1 || node.id === TOAST_ID) continue;
            if (node.tagName === 'STYLE' || (node.tagName === 'LINK' && /stylesheet/i.test(node.rel || ''))) {
              if (node.id !== BASE_STYLE_ID && node.id !== FILTER_STYLE_ID && node.id !== SHEET_STYLE_ID && !node.hasAttribute('data-ar-dm-remote-sheet')) {
                scheduleDebouncedRescan(120, false);
              }
              continue;
            }
            if (!SKIP_TAGS.has(node.tagName)) {
              queueSubtree(node, false);
              addedAny = true;
            }
          }
        } else if (m.type === 'attributes') {
          const target = m.target;
          if (target && target.nodeType === 1 && target.id !== TOAST_ID && !SKIP_TAGS.has(target.tagName)) {
            if (target === document.documentElement || target === document.body) {
              // Only rescan root on actual theme/class switches, never on noisy ARIA/data/style toggles
              if (m.attributeName === 'class' || m.attributeName === 'data-theme') {
                if (!shouldThrottleElementMutation(target)) {
                  scheduleDebouncedRescan(300, false);
                }
              }
            } else if (m.attributeName === 'style') {
              // Guard against microtask loops, per-element animation loops & ignore non-color style animations
              if (styledThisFrame.has(target) || shouldThrottleElementMutation(target)) continue;
              const st = target.style;
              if (!st) continue;
              const prev = appliedInlineValues.get(target);
              const curBg = st.getPropertyValue('background-color');
              const curColor = st.getPropertyValue('color');
              const bgChanged = Boolean(curBg && (!prev || prev.get('background-color') !== curBg));
              const colorChanged = Boolean(curColor && (!prev || prev.get('color') !== curColor));
              if (bgChanged || colorChanged) {
                originalInlineStyles.delete(target);
                appliedInlineValues.delete(target);
                queueElement(target, false);
                addedAny = true;
              } else if (!originalInlineStyles.has(target)) {
                // Newly revealed tooltip / popover / modal shown via inline style (opacity/transform/display)
                const role = target.getAttribute ? target.getAttribute('role') : null;
                if (role === 'tooltip' || role === 'menu' || role === 'dialog' || role === 'listbox' || st.visibility === 'visible' || st.opacity === '1') {
                  queueSubtree(target, false, 40);
                  addedAny = true;
                }
              }
            } else if (m.attributeName === 'bgcolor') {
              if (!styledThisFrame.has(target) && !shouldThrottleElementMutation(target)) {
                queueElement(target, true);
                addedAny = true;
              }
            } else if (m.attributeName === 'aria-hidden') {
              if (target.getAttribute('aria-hidden') !== 'true' && !shouldThrottleElementMutation(target)) {
                queueSubtree(target, false, 40);
                addedAny = true;
              }
            } else {
              // Class / state change: rate-limit noisy animated/ripple elements so CPU never spikes on ANY domain
              if (shouldThrottleElementMutation(target)) continue;
              const isStateAttr = m.attributeName !== 'class';
              if (isStateAttr || isInteractiveButtonElement(target)) {
                pendingClassChecks.add(target);
                queueSubtree(target, false, 20);
                addedAny = true;
              } else {
                pendingClassChecks.add(target);
                const kids = target.children;
                if (kids && kids.length > 0 && kids.length <= 6) {
                  for (let k = 0; k < kids.length; k++) {
                    pendingClassChecks.add(kids[k]);
                  }
                }
                if (!originalInlineStyles.has(target)) {
                  queueElement(target, false);
                }
                addedAny = true;
              }
            }
          }
        }
      }
      // Schedule via rAF so MutationObserver NEVER blocks the main thread or causes scroll jank!
      if (addedAny && (pendingElements.size > 0 || pendingClassChecks.size > 0)) {
        scheduleFlush();
      }
    });

    observer.observe(root, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['class', 'style', 'bgcolor', 'hidden', 'open', 'disabled', 'aria-hidden', 'aria-expanded', 'aria-selected', 'aria-pressed', 'aria-current', 'aria-checked', 'data-state', 'data-theme', 'data-active', 'data-selected', 'data-open', 'data-visible', 'data-show']
    });
    activeObservers.add(observer);
  }

  function disconnectAllObservers() {
    clearSettleTimers();
    for (const obs of activeObservers) {
      try { obs.disconnect(); } catch {}
    }
    activeObservers.clear();
    observedRoots.clear();
    if (headObserver) {
      try { headObserver.disconnect(); } catch {}
      headObserver = null;
    }
    if (rafHandle) {
      cancelAnimationFrame(rafHandle);
      rafHandle = 0;
    }
    pendingElements.clear();
    pendingClassChecks.clear();
  }

  // ---- Base & Filter Stylesheets ----

  function buildBaseCss(config) {
    const mode = config.mode || 'smart';
    if (mode === 'dim') {
      // Dim mode uses the non-layout-breaking backdrop-filter overlay instead of html { filter }
      return '';
    }
    if (mode === 'invert') {
      // Fast Smart Invert compatibility engine for canvas, WebGL, and closed Shadow DOM sites
      // Double-inverts media so photos, videos, and iframes preserve authentic colors!
      return `
        html {
          color-scheme: dark !important;
          background-color: #ffffff !important;
          filter: invert(1) hue-rotate(180deg) !important;
        }
        img, video, picture, iframe, embed, object,
        [role="img"], [style*="background-image"] {
          filter: invert(1) hue-rotate(180deg) !important;
        }
        img svg, svg img {
          filter: none !important;
        }
      `;
    }

    const isPureBlack = mode !== 'charcoal';
    const bgBase = isPureBlack ? '#000000' : '#141519';
    const bgInput = isPureBlack ? '#101218' : '#1d1f26';
    const textMain = isPureBlack ? '#f4f5f8' : '#eceef2';
    const textMuted = '#9ea6b8';
    const borderSubtle = isPureBlack ? 'rgba(255, 255, 255, 0.18)' : 'rgba(255, 255, 255, 0.14)';

    return `
      html {
        color-scheme: dark !important;
        background-color: ${bgBase} !important;
        color: ${textMain} !important;
        transition: none !important;
      }
      body {
        background-color: ${bgBase} !important;
        color: ${textMain} !important;
        transition: none !important;
      }
      iframe {
        color-scheme: dark;
        background-color: ${bgBase};
      }
      /* 0ms C++-level rules for HTML email tables & white inline styles (zero white flash!) */
      [bgcolor="#ffffff" i], [bgcolor="#fff" i], [bgcolor="white" i],
      [bgcolor="#fafafa" i], [bgcolor="#f8f9fa" i], [bgcolor="#f5f5f5" i],
      [bgcolor="#f5f5f7" i], [bgcolor="#f2f2f2" i], [bgcolor="#f0f0f0" i],
      [bgcolor="#eeeeee" i], [bgcolor="#eee" i], [bgcolor="#f7f7f7" i] {
        background-color: ${bgBase} !important;
        color: ${textMain} !important;
      }
      [style*="background-color: rgb(255, 255, 255)" i],
      [style*="background-color:rgb(255,255,255)" i],
      [style*="background-color: #ffffff" i],
      [style*="background-color:#ffffff" i],
      [style*="background-color: #fff" i],
      [style*="background-color:#fff" i],
      [style*="background-color: white" i],
      [style*="background-color:white" i],
      [style*="background: #ffffff" i],
      [style*="background:#ffffff" i],
      [style*="background: #fff" i],
      [style*="background:#fff" i],
      [style*="background: white" i],
      [style*="background:white" i] {
        background-color: ${bgBase} !important;
      }
      /* Suppress bright white hover boxes on ::before / ::after icon overlays */
      [data-ar-dm-hover-before="1"]::before {
        background-color: transparent !important;
      }
      [data-ar-dm-hover-after="1"]::after {
        background-color: transparent !important;
      }
      /* Darken large bright ::before / ::after card backdrop pseudo-elements */
      [data-ar-dm-bg-before="1"]::before {
        background-color: ${isPureBlack ? '#0e1016' : '#1b1d24'} !important;
      }
      [data-ar-dm-bg-after="1"]::after {
        background-color: ${isPureBlack ? '#0e1016' : '#1b1d24'} !important;
      }
      /* Ensure dark monochrome pseudo-element icons & CSS border carets stay crisp on dark surfaces */
      [data-ar-dm-icon-before="1"]::before {
        filter: invert(1) brightness(1.18) !important;
        opacity: 0.92 !important;
      }
      [data-ar-dm-icon-after="1"]::after {
        filter: invert(1) brightness(1.18) !important;
        opacity: 0.92 !important;
      }
      /* Prevent multiply/darken blend modes from turning images & illustrations black */
      img, svg, canvas, [role="img"], g, path, rect, circle {
        mix-blend-mode: normal !important;
      }
      input:not([type="checkbox"]):not([type="radio"]):not([type="range"]):not([type="color"]):not([type="submit"]):not([type="button"]):not([type="reset"]),
      textarea,
      select,
      [contenteditable="true"],
      [role="textbox"] {
        color: ${textMain} !important;
        color-scheme: dark !important;
        border-color: ${borderSubtle} !important;
        caret-color: #60a5fa !important;
      }
      select,
      textarea {
        background-color: ${bgInput} !important;
      }
      input:-webkit-autofill,
      input:-webkit-autofill:hover,
      input:-webkit-autofill:focus,
      textarea:-webkit-autofill,
      select:-webkit-autofill {
        -webkit-box-shadow: 0 0 0 1000px ${bgInput} inset !important;
        -webkit-text-fill-color: ${textMain} !important;
        transition: background-color 5000s ease-in-out 0s !important;
      }
      option,
      optgroup {
        background-color: ${bgInput} !important;
        color: ${textMain} !important;
      }
      ::file-selector-button {
        background-color: #1c1e26 !important;
        color: ${textMain} !important;
        border: 1px solid ${borderSubtle} !important;
      }
      ::placeholder {
        color: ${textMuted} !important;
        opacity: 1 !important;
      }
      hr {
        border-color: ${borderSubtle} !important;
      }
      ::selection {
        background-color: rgba(59, 130, 246, 0.42) !important;
        color: #ffffff !important;
      }
      ::-webkit-scrollbar {
        background-color: ${bgBase};
      }
      ::-webkit-scrollbar-thumb {
        background-color: #363945;
        border-radius: 6px;
      }
      ::-webkit-scrollbar-thumb:hover {
        background-color: #4c5061;
      }
    `;
  }

  // Non-layout-breaking filter overlay (never sets filter on <html>, so position:fixed never breaks!)
  function syncFilterOverlay(config) {
    if (!isTopFrame) return;
    const host = document.documentElement;
    if (!host) return;
    const existing = document.getElementById(OVERLAY_ID);

    if (!config || !currentlyApplied) {
      if (existing) {
        isInternalMutation = true;
        try {
          existing.remove();
          drainOwnMutationRecords();
        } finally {
          isInternalMutation = false;
        }
      }
      return;
    }

    const mode = config.mode || 'smart';
    const brightness = Math.max(50, Math.min(150, Number(config.brightness) || 100));
    const contrast = Math.max(50, Math.min(150, Number(config.contrast) || 100));
    const sepia = Math.max(0, Math.min(60, Number(config.sepia) || 0));
    const grayscale = Math.max(0, Math.min(100, Number(config.grayscale) || 0));

    const parts = [];
    if (mode === 'dim') {
      const dimBrightness = Math.round(brightness * 0.82);
      const dimSepia = Math.min(60, sepia + 8);
      parts.push(`brightness(${dimBrightness}%)`);
      if (contrast !== 100) parts.push(`contrast(${contrast}%)`);
      if (dimSepia > 0) parts.push(`sepia(${dimSepia}%)`);
      if (grayscale > 0) parts.push(`grayscale(${grayscale}%)`);
    } else {
      if (brightness !== 100) parts.push(`brightness(${brightness}%)`);
      if (contrast !== 100) parts.push(`contrast(${contrast}%)`);
      if (sepia > 0) parts.push(`sepia(${sepia}%)`);
      if (grayscale > 0) parts.push(`grayscale(${grayscale}%)`);
    }

    if (parts.length === 0) {
      if (existing) {
        isInternalMutation = true;
        try {
          existing.remove();
          drainOwnMutationRecords();
        } finally {
          isInternalMutation = false;
        }
      }
      return;
    }

    const filterVal = parts.join(' ');
    isInternalMutation = true;
    try {
      let el = existing;
      if (!el) {
        el = document.createElement('div');
        el.id = OVERLAY_ID;
        el.setAttribute('aria-hidden', 'true');
        Object.assign(el.style, {
          position: 'fixed',
          inset: '0',
          width: '100vw',
          height: '100vh',
          pointerEvents: 'none',
          zIndex: '2147483646',
          background: 'transparent'
        });
        host.appendChild(el);
      }
      el.style.backdropFilter = filterVal;
      el.style.webkitBackdropFilter = filterVal;
      drainOwnMutationRecords();
    } finally {
      isInternalMutation = false;
    }
  }

  function buildFilterTuningCss() {
    // Filter tuning is handled via syncFilterOverlay() to prevent html stacking-context traps
    return '';
  }

  function setOrRemoveStyleInDoc(doc, id, cssText) {
    if (!doc) return;
    const existing = doc.getElementById(id);
    if (!cssText) {
      if (existing) {
        isInternalMutation = true;
        try {
          existing.remove();
          drainOwnMutationRecords();
        } finally {
          isInternalMutation = false;
        }
      }
      return;
    }
    let el = existing;
    if (!el) {
      el = doc.createElement('style');
      el.id = id;
      isInternalMutation = true;
      try {
        (doc.head || doc.documentElement).appendChild(el);
        drainOwnMutationRecords();
      } finally {
        isInternalMutation = false;
      }
    }
    if (el.textContent !== cssText) {
      isInternalMutation = true;
      try {
        el.textContent = cssText;
        drainOwnMutationRecords();
      } finally {
        isInternalMutation = false;
      }
    }
  }

  function setOrRemoveStyle(id, cssText) {
    setOrRemoveStyleInDoc(document, id, cssText);
  }

  // ---- Proactive CSS Stylesheet Mirroring (0ms SPA / Mail Inbox / Hover / Modal Dark Mode) ----

  const NAMED_SHEET_COLORS = {
    white: { r: 255, g: 255, b: 255, a: 1 },
    black: { r: 0, g: 0, b: 0, a: 1 },
    whitesmoke: { r: 245, g: 245, b: 245, a: 1 },
    ghostwhite: { r: 248, g: 248, b: 255, a: 1 },
    aliceblue: { r: 240, g: 248, b: 255, a: 1 },
    gainsboro: { r: 220, g: 220, b: 220, a: 1 },
    lightgray: { r: 211, g: 211, b: 211, a: 1 },
    lightgrey: { r: 211, g: 211, b: 211, a: 1 },
    silver: { r: 192, g: 192, b: 192, a: 1 },
    gray: { r: 128, g: 128, b: 128, a: 1 },
    grey: { r: 128, g: 128, b: 128, a: 1 },
    dimgray: { r: 105, g: 105, b: 105, a: 1 },
    dimgrey: { r: 105, g: 105, b: 105, a: 1 }
  };

  function parseHslColor(str) {
    if (!str) return null;
    const m = str.match(/hsla?\(\s*([\d.]+)(?:deg)?[,\s]+([\d.]+)%[,\s]+([\d.]+)%(?:[\s,/]+([\d.]+%?))?\s*\)/i);
    if (!m) return null;
    const h = ((parseFloat(m[1]) % 360) + 360) % 360;
    const s = Math.max(0, Math.min(1, parseFloat(m[2]) / 100));
    const l = Math.max(0, Math.min(1, parseFloat(m[3]) / 100));
    let a = 1;
    if (m[4] !== undefined) {
      a = m[4].endsWith('%') ? parseFloat(m[4]) / 100 : parseFloat(m[4]);
    }
    const rgb = hslToRgb(h, s, l);
    return { r: rgb.r, g: rgb.g, b: rgb.b, a };
  }

  function resolveCssRuleVar(val, rootCs) {
    let out = String(val || '').trim();
    if (!out.includes('var(')) return out;
    for (let pass = 0; pass < 3 && out.includes('var('); pass++) {
      const next = out.replace(/var\(\s*(--[a-zA-Z0-9_-]+)\s*(?:,\s*([^()]+))?\)/g, (_m, name, fb) => {
        if (rootCs) {
          const v = rootCs.getPropertyValue(name);
          if (v && v.trim()) return v.trim();
        }
        if (fb !== undefined && fb.trim()) return fb.trim();
        if (/opacity/i.test(name)) return '1';
        return '';
      });
      if (next === out) break;
      out = next.trim();
    }
    return out;
  }

  function parseCssRuleColor(val, rootCs) {
    if (!val) return null;
    const resolved = resolveCssRuleVar(val, rootCs);
    const s = resolved.trim().toLowerCase();
    if (!s || s === 'none' || s === 'transparent' || s === 'inherit' || s === 'initial' || s === 'unset' || s === 'currentcolor' || s.includes('var(') || s.includes('url(') || s.includes('gradient(')) {
      return null;
    }
    if (NAMED_SHEET_COLORS[s]) return NAMED_SHEET_COLORS[s];
    if (s.startsWith('#')) {
      let h = s.slice(1);
      if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
      else if (h.length === 4) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2] + h[3] + h[3];
      if (h.length === 6 || h.length === 8) {
        return {
          r: parseInt(h.slice(0, 2), 16),
          g: parseInt(h.slice(2, 4), 16),
          b: parseInt(h.slice(4, 6), 16),
          a: h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1
        };
      }
      return null;
    }
    if (s.startsWith('rgb') || s.startsWith('oklch') || s.startsWith('oklab') || s.startsWith('color(')) return parseRgba(s);
    if (s.startsWith('hsl')) return parseHslColor(s);
    return null;
  }

  function transformCssRulesList(rules, isPureBlack, out, rootCs) {
    if (!rules) return;
    for (let i = 0; i < rules.length; i++) {
      const rule = rules[i];
      if (!rule) continue;
      if (rule.type === 1 && rule.selectorText && rule.style) {
        const st = rule.style;
        const decls = [];
        let keptVibrantBg = false;
        const isHoverRule = /:(?:hover|focus|focus-visible|active)\b/i.test(rule.selectorText);

        // Detect CSS mask-image icons & dark monochrome pseudo-element icons (::before / ::after)
        const maskImg = st.getPropertyValue('mask-image') || st.getPropertyValue('-webkit-mask-image') || '';
        const isMaskIconRule = Boolean(maskImg && /url\(/i.test(maskImg));
        const bgImgVal = st.backgroundImage || '';
        const contentVal = st.content || '';
        let hasDarkMonoIconUrl = false;
        if (bgImgVal && /url\(/i.test(bgImgVal)) {
          const m = bgImgVal.match(/url\(\s*["']?([^"')]+)["']?\s*\)/i);
          if (m && m[1] && isLikelyDarkMonoIconUrl(m[1].trim())) hasDarkMonoIconUrl = true;
        }
        if (!hasDarkMonoIconUrl && contentVal && /url\(/i.test(contentVal)) {
          const m = contentVal.match(/url\(\s*["']?([^"')]+)["']?\s*\)/i);
          if (m && m[1] && isLikelyDarkMonoIconUrl(m[1].trim())) hasDarkMonoIconUrl = true;
        }
        if (hasDarkMonoIconUrl) {
          decls.push('filter:invert(1) brightness(1.1)');
        }

        // White fade-out linear-gradient column/edge masks
        if (bgImgVal && bgImgVal.includes('gradient(')) {
          const gradRes = transformGradientBackground(bgImgVal, isPureBlack);
          if (gradRes && gradRes.css) {
            const imp = st.getPropertyPriority('background-image') ? ' !important' : '';
            decls.push(`background-image:${gradRes.css}${imp}`);
          }
        }

        // Hairline column/card divider box-shadows
        const shadowVal = st.boxShadow;
        if (shadowVal && shadowVal !== 'none') {
          const nextShadow = transformBoxShadow(shadowVal);
          if (nextShadow) {
            const imp = st.getPropertyPriority('box-shadow') ? ' !important' : '';
            decls.push(`box-shadow:${nextShadow}${imp}`);
          }
        }

        const rawBgProp = st.backgroundColor || (() => {
          const shorthand = st.getPropertyValue('background');
          if (!shorthand || /url\(|gradient\(/i.test(shorthand)) return '';
          return shorthand.trim();
        })();
        if (rawBgProp) {
          const rgba = parseCssRuleColor(rawBgProp, rootCs);
          if (rgba && rgba.a >= 0.04) {
            if (isMaskIconRule) {
              const nextIcon = transformForegroundColor(rgba, false, 0);
              if (nextIcon) {
                const imp = st.getPropertyPriority('background-color') || st.getPropertyPriority('background') ? ' !important' : '';
                decls.push(`background-color:${nextIcon}${imp}`);
              }
            } else {
              const { l, chroma } = rgbToHsl(rgba.r, rgba.g, rgba.b);
              if (isHoverRule && ((l > 0.50 && chroma < 0.14) || l > 0.72)) {
                const imp = st.getPropertyPriority('background-color') || st.getPropertyPriority('background') ? ' !important' : '';
                decls.push(`background-color:rgba(255,255,255,0.09)${imp}`);
              } else {
                const bgRes = transformBackgroundColor(rgba, isPureBlack, false);
                if (bgRes.changed && bgRes.css) {
                  const imp = st.getPropertyPriority('background-color') || st.getPropertyPriority('background') ? ' !important' : '';
                  decls.push(`background-color:${bgRes.css}${imp}`);
                } else if (bgRes.keepText) {
                  keptVibrantBg = true;
                }
              }
            }
          }
        }

        // Darken Material 3 / Google OGS / design-system bright surface CSS custom properties
        for (let pIdx = 0; pIdx < st.length; pIdx++) {
          const propName = st[pIdx];
          if (!propName || !propName.startsWith('--')) continue;
          if (!/(?:surface|background|bg|card|container|sheet|dialog|popover|panel|elevation)/i.test(propName)) continue;
          if (/(?:on-surface|on-background|text|ink|icon|border|outline|shadow|scrim)/i.test(propName)) continue;
          const varVal = st.getPropertyValue(propName);
          const vRgba = parseCssRuleColor(varVal, rootCs);
          if (!vRgba || vRgba.a < 0.5) continue;
          const { l, chroma } = rgbToHsl(vRgba.r, vRgba.g, vRgba.b);
          if ((l > 0.65 && chroma < 0.14) || l > 0.82) {
            const vRes = transformBackgroundColor(vRgba, isPureBlack, false);
            if (vRes.changed && vRes.css) {
              decls.push(`${propName}:${vRes.css}`);
            }
          }
        }

        if (!keptVibrantBg && st.color) {
          const cRgba = parseCssRuleColor(st.color, rootCs);
          if (cRgba && cRgba.a >= 0.05) {
            const { l, chroma } = rgbToHsl(cRgba.r, cRgba.g, cRgba.b);
            if ((chroma < 0.14 && l < 0.68) || (chroma >= 0.14 && l < 0.55)) {
              const nextC = transformForegroundColor(cRgba, false, 0);
              if (nextC) {
                const imp = st.getPropertyPriority('color') ? ' !important' : '';
                decls.push(`color:${nextC}${imp}`);
              }
            }
          }
        }

        // SVG fill & stroke rules inside stylesheets
        const svgPaintProps = ['fill', 'stroke'];
        for (let s = 0; s < svgPaintProps.length; s++) {
          const sp = svgPaintProps[s];
          const sVal = st.getPropertyValue(sp);
          if (!sVal) continue;
          const sRgba = parseCssRuleColor(sVal, rootCs);
          if (!sRgba || sRgba.a < 0.05) continue;
          const { l, chroma } = rgbToHsl(sRgba.r, sRgba.g, sRgba.b);
          if ((chroma < 0.14 && l < 0.58) || (chroma >= 0.14 && l < 0.48)) {
            const nextS = transformForegroundColor(sRgba, false, 0, true);
            if (nextS) {
              const imp = st.getPropertyPriority(sp) ? ' !important' : '';
              decls.push(`${sp}:${nextS}${imp}`);
            }
          }
        }

        const borderProps = ['border-top-color', 'border-right-color', 'border-bottom-color', 'border-left-color'];
        for (let b = 0; b < borderProps.length; b++) {
          const bp = borderProps[b];
          const bVal = st.getPropertyValue(bp);
          if (!bVal) continue;
          const bRgba = parseCssRuleColor(bVal, rootCs);
          if (!bRgba || bRgba.a < 0.04) continue;
          const { l, chroma } = rgbToHsl(bRgba.r, bRgba.g, bRgba.b);
          if (chroma < 0.14 && (l > 0.55 || l < 0.22)) {
            const nextB = transformBorderColor(bRgba, false);
            if (nextB) {
              const imp = st.getPropertyPriority(bp) ? ' !important' : '';
              decls.push(`${bp}:${nextB}${imp}`);
            }
          }
        }

        if (decls.length > 0) {
          out.push(`${rule.selectorText}{${decls.join(';')}}`);
        }
      } else if (rule.cssRules && rule.cssRules.length > 0) {
        const inner = [];
        transformCssRulesList(rule.cssRules, isPureBlack, inner, rootCs);
        if (inner.length > 0) {
          if (rule.type === 4 && rule.conditionText) {
            out.push(`@media ${rule.conditionText}{${inner.join('')}}`);
          } else if (rule.type === 12 && rule.conditionText) {
            out.push(`@supports ${rule.conditionText}{${inner.join('')}}`);
          } else {
            out.push(inner.join(''));
          }
        }
      }
    }
  }

  function syncStylesheetOverrides(rootOrDoc, isPureBlack) {
    if (!rootOrDoc || !currentlyApplied || currentConfig.mode === 'dim') return;
    const isShadow = typeof ShadowRoot !== 'undefined' && rootOrDoc instanceof ShadowRoot;
    const out = [];
    let rootCs = null;
    try {
      const targetRoot = isShadow ? rootOrDoc.host : (rootOrDoc.documentElement || document.documentElement);
      if (targetRoot) rootCs = getComputedStyle(targetRoot);
    } catch {}

    // 1. Collect standard styleSheets + constructible adoptedStyleSheets (Lit, Polymer, YouTube, Web Components)
    const allSheets = [];
    if (rootOrDoc.styleSheets) {
      for (let i = 0; i < rootOrDoc.styleSheets.length; i++) allSheets.push(rootOrDoc.styleSheets[i]);
    }
    try {
      if (rootOrDoc.adoptedStyleSheets && rootOrDoc.adoptedStyleSheets.length > 0) {
        for (let i = 0; i < rootOrDoc.adoptedStyleSheets.length; i++) allSheets.push(rootOrDoc.adoptedStyleSheets[i]);
      }
    } catch {}

    for (let i = 0; i < allSheets.length; i++) {
      const sheet = allSheets[i];
      if (!sheet) continue;
      const owner = sheet.ownerNode;
      if (
        owner &&
        (owner.id === BASE_STYLE_ID ||
          owner.id === FILTER_STYLE_ID ||
          owner.id === SHEET_STYLE_ID ||
          (owner.hasAttribute && owner.hasAttribute('data-ar-dm-remote-sheet')))
      ) {
        continue;
      }

      try {
        const rules = sheet.cssRules;
        if (rules && rules.length > 0) {
          const textLen = (owner && owner.tagName === 'STYLE' && owner.textContent) ? owner.textContent.length : -1;
          const cached = sheetRuleCache.get(sheet);
          if (cached && cached.isPureBlack === isPureBlack && cached.ruleCount === rules.length && cached.textLen === textLen) {
            if (cached.css) out.push(cached.css);
          } else {
            const sheetOut = [];
            transformCssRulesList(rules, isPureBlack, sheetOut, rootCs);
            const sheetCss = sheetOut.join('');
            sheetRuleCache.set(sheet, { isPureBlack, ruleCount: rules.length, textLen, css: sheetCss });
            if (sheetCss) out.push(sheetCss);
          }
        }
      } catch {
        // Cross-origin CDN stylesheet (e.g. Gmail gstatic.com / Outlook CDN) -> transform proactively in background.js!
        const href = sheet.href;
        const reqKey = `${isPureBlack ? '1' : '0'}|${href}`;
        if (!isShadow && href && /^https?:\/\//i.test(href) && !remoteCssRequested.has(reqKey)) {
          remoteCssRequested.add(reqKey);
          try {
            chrome.runtime.sendMessage(
              { type: 'darkmode-transform-css', url: href, isPureBlack },
              (res) => {
                if (chrome.runtime.lastError || !res || !res.css || !currentlyApplied || currentConfig.mode === 'dim') return;
                if (!rootOrDoc.documentElement) return;
                let styleEl = rootOrDoc.querySelector(`style[data-ar-dm-remote-sheet="${CSS.escape(href)}"]`);
                isInternalMutation = true;
                try {
                  if (!styleEl) {
                    styleEl = rootOrDoc.createElement('style');
                    styleEl.setAttribute('data-ar-dm-remote-sheet', href);
                    (rootOrDoc.head || rootOrDoc.documentElement).appendChild(styleEl);
                  }
                  if (styleEl.textContent !== res.css) {
                    styleEl.textContent = res.css;
                  }
                  drainOwnMutationRecords();
                } finally {
                  isInternalMutation = false;
                }
              }
            );
          } catch {}
        }
      }
    }

    const combinedCss = out.join('');
    if (isShadow) {
      let el = rootOrDoc.getElementById ? rootOrDoc.getElementById(SHEET_STYLE_ID) : rootOrDoc.querySelector(`#${SHEET_STYLE_ID}`);
      if (!combinedCss) {
        if (el) {
          isInternalMutation = true;
          try { el.remove(); drainOwnMutationRecords(); } finally { isInternalMutation = false; }
        }
        return;
      }
      isInternalMutation = true;
      try {
        if (!el) {
          el = document.createElement('style');
          el.id = SHEET_STYLE_ID;
          rootOrDoc.appendChild(el);
        }
        if (el.textContent !== combinedCss) el.textContent = combinedCss;
        drainOwnMutationRecords();
      } finally {
        isInternalMutation = false;
      }
      return;
    }

    setOrRemoveStyleInDoc(rootOrDoc, SHEET_STYLE_ID, combinedCss);
    // Keep our override style tag at the very end of <head> so equal-specificity rules win cleanly
    const sheetEl = rootOrDoc.getElementById(SHEET_STYLE_ID);
    const head = rootOrDoc.head;
    if (sheetEl && head && head.lastElementChild !== sheetEl) {
      isInternalMutation = true;
      try {
        head.appendChild(sheetEl);
        drainOwnMutationRecords();
      } finally {
        isInternalMutation = false;
      }
    }
  }

  function removeAllSheetOverrides(doc) {
    if (!doc) return;
    setOrRemoveStyleInDoc(doc, SHEET_STYLE_ID, '');
    const remotes = doc.querySelectorAll ? doc.querySelectorAll('style[data-ar-dm-remote-sheet]') : [];
    if (remotes.length > 0) {
      isInternalMutation = true;
      try {
        for (const node of remotes) node.remove();
        drainOwnMutationRecords();
      } finally {
        isInternalMutation = false;
      }
    }
  }

  // ---- Native Dark Mode Detection ----

  function detectNativeDarkMode(allowProbeWhileApplied = false) {
    try {
      const html = document.documentElement;
      const body = document.body;
      if (!html) return false;

      if (currentlyApplied && !allowProbeWhileApplied) return isNativeDark;

      const metaScheme = document.querySelector('meta[name="color-scheme"]');
      if (metaScheme) {
        const content = (metaScheme.getAttribute('content') || '').trim().toLowerCase();
        if (content === 'dark' || content === 'only dark') return true;
      }

      if (html.hasAttribute('dark')) return true;

      const themeAttr = (
        html.getAttribute('data-theme') ||
        html.getAttribute('data-color-mode') ||
        html.getAttribute('data-bs-theme') ||
        (body && body.getAttribute('data-theme')) ||
        ''
      ).toLowerCase();
      if (themeAttr === 'dark' || themeAttr === 'night') return true;

      const htmlCls = typeof html.className === 'string' ? html.className : '';
      const bodyCls = body && typeof body.className === 'string' ? body.className : '';
      if (/\b(?:dark|theme-dark|dark-theme|dark-mode)\b/i.test(htmlCls) || /\b(?:theme-dark|dark-theme|dark-mode)\b/i.test(bodyCls)) {
        return true;
      }

      if (body) {
        // Temporarily disable our injected style tags for 1 synchronous read if probing at DOMContentLoaded
        const baseEl = allowProbeWhileApplied ? document.getElementById(BASE_STYLE_ID) : null;
        const sheetEl = allowProbeWhileApplied ? document.getElementById(SHEET_STYLE_ID) : null;
        const baseWasDisabled = baseEl ? baseEl.disabled : false;
        const sheetWasDisabled = sheetEl ? sheetEl.disabled : false;
        try {
          if (baseEl) baseEl.disabled = true;
          if (sheetEl) sheetEl.disabled = true;
          const bodyRgba = parseRgba(getComputedStyle(body).backgroundColor);
          if (bodyRgba && bodyRgba.a >= 0.35) {
            return relativeLuminance(bodyRgba.r, bodyRgba.g, bodyRgba.b) < 0.16;
          }
          const htmlRgba = parseRgba(getComputedStyle(html).backgroundColor);
          if (htmlRgba && htmlRgba.a >= 0.35) {
            return relativeLuminance(htmlRgba.r, htmlRgba.g, htmlRgba.b) < 0.16;
          }
        } finally {
          if (baseEl) baseEl.disabled = baseWasDisabled;
          if (sheetEl) sheetEl.disabled = sheetWasDisabled;
        }
      }
      return false;
    } catch {
      return false;
    }
  }

  function evaluateShouldApply(config) {
    if (!config || !config.enabled) {
      return { active: false, source: 'disabled' };
    }

    const pageKey = getPageKey();
    const hostKey = getHostKey();

    // Priority 1: Specific page rule
    if (pageKey && config.pageRules && config.pageRules[pageKey]) {
      return { active: config.pageRules[pageKey] === 'on', source: 'page' };
    }

    // Priority 2: Main domain / site rule
    const matchedSite = findSiteRule(config.siteRules, hostKey);
    if (matchedSite) {
      return { active: matchedSite.value === 'on', source: 'site', matchedKey: matchedSite.key };
    }

    // Priority 3: Global auto-apply ("Apply to all sites & pages") or optional automation
    let globalActive = Boolean(config.applyAll);
    if (!globalActive && config.followSystem) {
      try {
        if (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) {
          globalActive = true;
        }
      } catch {}
    }
    if (!globalActive && config.scheduleEnabled) {
      if (isWithinSchedule(config.scheduleStart, config.scheduleEnd)) {
        globalActive = true;
      }
    }

    if (globalActive && config.skipNativeDark && (isNativeDark || isHeavyNativeDarkSocialHost(hostKey))) {
      return { active: false, source: 'native-dark' };
    }

    return { active: globalActive, source: globalActive ? 'global' : 'off' };
  }

  function isHeavyNativeDarkSocialHost(hostKey) {
    if (!hostKey) return false;
    const h = String(hostKey).toLowerCase();
    return (
      h === 'linkedin.com' || h.endsWith('.linkedin.com') ||
      h === 'facebook.com' || h.endsWith('.facebook.com') ||
      h === 'messenger.com' || h.endsWith('.messenger.com') ||
      h === 'x.com' || h.endsWith('.x.com') ||
      h === 'twitter.com' || h.endsWith('.twitter.com')
    );
  }

  // ---- Instant Hover / Focus Guard (Prevents Bright White Hover Squares Over Icons!) ----
  const hoverRestores = new Map(); // el -> { value, priority }
  let hoverGuardAttached = false;
  let pendingHoverTarget = null;
  let hoverRafHandle = 0;
  let hoverThrottleTimer = 0;
  let lastHoverCheckAt = 0;

  function restoreHoverElement(el) {
    const saved = hoverRestores.get(el);
    if (!saved || !el) return;
    hoverRestores.delete(el);
    isInternalMutation = true;
    try {
      if (saved.hasBg && el.style) {
        if (saved.value) {
          el.style.setProperty('background-color', saved.value, saved.priority || '');
        } else {
          el.style.removeProperty('background-color');
        }
      }
      if (saved.pseudoBefore) el.removeAttribute('data-ar-dm-hover-before');
      if (saved.pseudoAfter) el.removeAttribute('data-ar-dm-hover-after');
      drainOwnMutationRecords();
    } finally {
      isInternalMutation = false;
    }
  }

  function clearAllHoverOverrides() {
    for (const el of Array.from(hoverRestores.keys())) {
      restoreHoverElement(el);
    }
  }

  function isBrightNeutralBg(bgStr) {
    const bg = parseRgba(bgStr);
    if (!bg || bg.a < 0.08) return false;
    const { l, chroma } = rgbToHsl(bg.r, bg.g, bg.b);
    return (l > 0.50 && chroma < 0.14) || l > 0.72;
  }

  function processHoverTarget(startTarget) {
    if (!currentlyApplied || currentConfig.mode === 'dim' || isScrolling) return;
    let node = startTarget;
    if (!node || node.nodeType !== 1 || !node.isConnected) return;
    let depth = 0;
    while (node && node.nodeType === 1 && depth < 3) {
      if (node === document.body || node === document.documentElement || node.id === TOAST_ID || node.id === OVERLAY_ID) break;
      if (!hoverRestores.has(node) && !SKIP_TAGS.has(node.tagName)) {
        try {
          const cs = getComputedStyle(node);
          const needBg = isBrightNeutralBg(cs.backgroundColor);
          const checkPseudo = isInteractiveButtonElement(node) || node.tagName === 'A' || node.tagName === 'I' || node.tagName === 'SPAN';
          let needBefore = false;
          let needAfter = false;
          if (checkPseudo) {
            const beforeCs = getComputedStyle(node, '::before');
            const afterCs = getComputedStyle(node, '::after');
            needBefore = Boolean(beforeCs && beforeCs.content !== 'none' && beforeCs.content !== 'normal' && isBrightNeutralBg(beforeCs.backgroundColor));
            needAfter = Boolean(afterCs && afterCs.content !== 'none' && afterCs.content !== 'normal' && isBrightNeutralBg(afterCs.backgroundColor));
          }

          if (needBg || needBefore || needAfter) {
            const isEditableField = node.tagName === 'INPUT' || node.tagName === 'TEXTAREA' || node.tagName === 'SELECT' ||
              node.isContentEditable || (node.getAttribute && node.getAttribute('role') === 'textbox');
            const isEditableWrapper = depth === 1 && startTarget && (
              startTarget.tagName === 'INPUT' || startTarget.tagName === 'TEXTAREA' || startTarget.isContentEditable ||
              (startTarget.getAttribute && startTarget.getAttribute('role') === 'textbox')
            );
            if ((isEditableField || isEditableWrapper) && needBg) {
              queueElement(node, true);
              scheduleFlush();
              node = node.parentElement;
              depth++;
              continue;
            }
            hoverRestores.set(node, {
              hasBg: needBg,
              value: needBg ? node.style.getPropertyValue('background-color') : '',
              priority: needBg ? node.style.getPropertyPriority('background-color') : '',
              pseudoBefore: needBefore,
              pseudoAfter: needAfter
            });
            const w = parseFloat(cs.width) || 0;
            const h = parseFloat(cs.height) || 0;
            const isSmallIconBtn = w > 0 && w <= 72 && h > 0 && h <= 72;
            const hoverBg = isSmallIconBtn ? 'rgba(255, 255, 255, 0.10)' : 'rgb(20, 23, 30)';
            isInternalMutation = true;
            try {
              if (needBg) {
                node.style.setProperty('background-color', hoverBg, 'important');
                markStyledThisFrame(node);
              }
              if (needBefore) node.setAttribute('data-ar-dm-hover-before', '1');
              if (needAfter) node.setAttribute('data-ar-dm-hover-after', '1');
              drainOwnMutationRecords();
            } finally {
              isInternalMutation = false;
            }
            const targetRef = node;
            targetRef.addEventListener('pointerleave', () => restoreHoverElement(targetRef), { once: true });
            targetRef.addEventListener('focusout', () => restoreHoverElement(targetRef), { once: true });
          }
        } catch {}
      }
      node = node.parentElement;
      depth++;
    }
  }

  function handleHoverOrFocusIn(e) {
    if (!currentlyApplied || currentConfig.mode === 'dim' || isScrolling) return;
    const target = e && e.target;
    if (!target || target.nodeType !== 1) return;
    pendingHoverTarget = target;
    if (hoverRafHandle || hoverThrottleTimer) return;
    const runHover = () => {
      hoverRafHandle = requestAnimationFrame(() => {
        hoverRafHandle = 0;
        lastHoverCheckAt = performance.now();
        const t = pendingHoverTarget;
        pendingHoverTarget = null;
        if (t) processHoverTarget(t);
      });
    };
    const elapsed = performance.now() - lastHoverCheckAt;
    if (elapsed < 40) {
      hoverThrottleTimer = setTimeout(() => {
        hoverThrottleTimer = 0;
        if (pendingHoverTarget) runHover();
      }, 40 - elapsed);
    } else {
      runHover();
    }
  }

  let scrollGuardTimer = 0;
  let scrollSettleTimer = 0;

  function runScrollStickyCheck() {
    if (!currentlyApplied || currentConfig.mode === 'dim' || isScrolling || !document.body) return;
    try {
      const candidates = document.body.querySelectorAll('header, nav, [role="toolbar"], [class*="toolbar" i], [class*="header" i], [class*="sticky" i]');
      let queued = false;
      for (let i = 0; i < candidates.length && i < 24; i++) {
        const el = candidates[i];
        if (!el || !el.isConnected) continue;
        pendingClassChecks.add(el);
        queued = true;
      }
      if (queued) {
        scheduleFlush();
      }
    } catch {}
  }

  function handleScrollGuard() {
    if (!currentlyApplied || currentConfig.mode === 'dim') return;
    isScrolling = true;
    if (scrollStateTimer) clearTimeout(scrollStateTimer);
    scrollStateTimer = setTimeout(() => {
      scrollStateTimer = 0;
      isScrolling = false;
    }, 140);
    // Trailing-only settle check prevents mid-scroll layout thrashing and jumping
    if (scrollSettleTimer) clearTimeout(scrollSettleTimer);
    scrollSettleTimer = setTimeout(() => {
      scrollSettleTimer = 0;
      runScrollStickyCheck();
    }, 220);
  }

  function handleClickSelectionGuard(e) {
    if (!currentlyApplied || currentConfig.mode === 'dim' || currentConfig.mode === 'invert') return;
    const clicked = e && e.target && e.target.nodeType === 1 ? e.target : null;
    if (!clicked) return;
    // Check clicked item and its row ancestors right after SPA click/route handlers run
    setTimeout(() => {
      if (!currentlyApplied || currentConfig.mode === 'dim' || currentConfig.mode === 'invert') return;
      let node = clicked;
      let depth = 0;
      let queued = false;
      while (node && node.nodeType === 1 && depth < 5) {
        if (node === document.body || node === document.documentElement) break;
        pendingClassChecks.add(node);
        queued = true;
        node = node.parentElement;
        depth++;
      }
      if (queued) {
        scheduleFlush();
      }
    }, 35);
  }

  function attachHoverGuard() {
    if (hoverGuardAttached) return;
    hoverGuardAttached = true;
    document.addEventListener('pointerover', handleHoverOrFocusIn, { passive: true, capture: true });
    document.addEventListener('focusin', handleHoverOrFocusIn, { passive: true, capture: true });
    document.addEventListener('click', handleClickSelectionGuard, { passive: true, capture: true });
    document.addEventListener('scroll', handleScrollGuard, { passive: true, capture: true });
  }

  function detachHoverGuard() {
    if (!hoverGuardAttached) return;
    hoverGuardAttached = false;
    document.removeEventListener('pointerover', handleHoverOrFocusIn, { capture: true });
    document.removeEventListener('focusin', handleHoverOrFocusIn, { capture: true });
    document.removeEventListener('click', handleClickSelectionGuard, { capture: true });
    document.removeEventListener('scroll', handleScrollGuard, { capture: true });
    if (hoverRafHandle) {
      cancelAnimationFrame(hoverRafHandle);
      hoverRafHandle = 0;
    }
    if (hoverThrottleTimer) {
      clearTimeout(hoverThrottleTimer);
      hoverThrottleTimer = 0;
    }
    pendingHoverTarget = null;
    isScrolling = false;
    if (scrollStateTimer) {
      clearTimeout(scrollStateTimer);
      scrollStateTimer = 0;
    }
    if (scrollGuardTimer) {
      clearTimeout(scrollGuardTimer);
      scrollGuardTimer = 0;
    }
    if (scrollSettleTimer) {
      clearTimeout(scrollSettleTimer);
      scrollSettleTimer = 0;
    }
    clearAllHoverOverrides();
  }

  // ---- Main Apply / Revert Lifecycle ----

  function startDynamicEngine(config) {
    const html = document.documentElement;
    if (!html) return;

    setOrRemoveStyle(BASE_STYLE_ID, buildBaseCss(config));
    setOrRemoveStyle(FILTER_STYLE_ID, buildFilterTuningCss(config));

    if (config.mode === 'dim' || config.mode === 'invert') {
      disconnectAllObservers();
      detachHoverGuard();
      restoreAllElements();
      removeAllSheetOverrides(document);
      html.setAttribute('data-ar-dm-painted', '1');
      return;
    }

    // Skip heavy DOM observation & walking inside hidden 0x0 tracker/loader sub-frames until visible
    if (!isTopFrame && window.innerWidth === 0 && window.innerHeight === 0) {
      html.setAttribute('data-ar-dm-painted', '1');
      const onReveal = () => {
        if (window.innerWidth > 0 || window.innerHeight > 0) {
          window.removeEventListener('resize', onReveal);
          if (currentlyApplied && currentConfig.mode !== 'dim' && currentConfig.mode !== 'invert') {
            startDynamicEngine(currentConfig);
          }
        }
      };
      window.addEventListener('resize', onReveal, { passive: true });
      return;
    }

    attachHoverGuard();
    const isPureBlack = config.mode !== 'charcoal';
    syncStylesheetOverrides(document, isPureBlack);

    const runWalk = () => {
      if (!currentlyApplied || currentConfig.mode === 'dim') return;
      const root = document.body || document.documentElement;
      if (!root) return;
      // Check native dark mode once DOM & stylesheets are ready so native dark sites use 0% CPU!
      if (currentConfig.skipNativeDark && !isNativeDark) {
        const decision = evaluateShouldApply(currentConfig);
        if (decision.source === 'global' && detectNativeDarkMode(true)) {
          isNativeDark = true;
          applyDarkMode(false, currentConfig);
          return;
        }
      }
      attachHeadObserver();
      attachRootObserver(document.documentElement);
      syncStylesheetOverrides(document, currentConfig.mode !== 'charcoal');
      queueSubtree(root, false);
      // Fast initial reveal batch (capped to 14ms / 600 nodes); remaining offscreen nodes finish smoothly via rAF
      flushPendingQueue(600);
      html.setAttribute('data-ar-dm-painted', '1');
    };

    if (document.body) {
      runWalk();
    } else {
      document.addEventListener('DOMContentLoaded', runWalk, { once: true });
      attachHeadObserver();
      attachRootObserver(document.documentElement);
    }

    // Rescan once external stylesheets and full page resources finish loading
    if (document.readyState !== 'complete') {
      window.addEventListener('load', () => {
        if (currentlyApplied && currentConfig.mode !== 'dim') {
          triggerNavigationRescan();
        }
      }, { once: true });
    }
  }

  function applyDarkMode(active, config) {
    const html = document.documentElement;
    if (!html) return;

    // Clean up any legacy style tag left over from an earlier extension reload
    const legacyStyle = document.getElementById('__ar-darkmode-style');
    if (legacyStyle) legacyStyle.remove();

    const modeChanged = appliedMode !== (config.mode || 'smart');
    const stateChanged = currentlyApplied !== active;

    html.setAttribute('data-ar-dm-ready', '1');

    if (active) {
      // If switching between Pure Black <-> Charcoal <-> Dim while active, cleanly reset overrides first
      if (currentlyApplied && modeChanged) {
        disconnectAllObservers();
        restoreAllElements();
        removeAllSheetOverrides(document);
        remoteCssRequested.clear();
      }
      currentlyApplied = true;
      appliedMode = config.mode || 'smart';
      html.setAttribute('data-ar-dm', 'on');

      if (stateChanged || modeChanged) {
        startDynamicEngine(config);
      } else {
        // Just update filter sliders / base styles smoothly without re-walking everything
        setOrRemoveStyle(BASE_STYLE_ID, buildBaseCss(config));
        setOrRemoveStyle(FILTER_STYLE_ID, buildFilterTuningCss(config));
      }
      syncFilterOverlay(config);
    } else {
      currentlyApplied = false;
      appliedMode = null;
      // Explicitly mark 'off' so darkmode-preload.css's anti-flash black shield (:not([data-ar-dm="off"])) never re-activates!
      html.setAttribute('data-ar-dm', 'off');
      html.removeAttribute('data-ar-dm-ready');
      html.removeAttribute('data-ar-dm-painted');
      disconnectAllObservers();
      detachHoverGuard();
      restoreAllElements();
      removeAllSheetOverrides(document);
      syncFilterOverlay(null);
      remoteCssRequested.clear();
      for (const sr of darkenedShadowRoots) {
        try {
          const el = sr.getElementById ? sr.getElementById(SHEET_STYLE_ID) : sr.querySelector(`#${SHEET_STYLE_ID}`);
          if (el) el.remove();
        } catch {}
      }
      darkenedShadowRoots.clear();
      for (const idoc of darkenedIframeDocs) {
        try {
          setOrRemoveStyleInDoc(idoc, BASE_STYLE_ID, '');
          removeAllSheetOverrides(idoc);
        } catch {}
      }
      darkenedIframeDocs.clear();
      setOrRemoveStyle(BASE_STYLE_ID, '');
      setOrRemoveStyle(FILTER_STYLE_ID, '');
    }
  }

  function refreshDarkMode() {
    const decision = evaluateShouldApply(currentConfig);
    const effectiveCfg = resolveEffectiveConfig(currentConfig);
    applyDarkMode(decision.active, effectiveCfg);
  }

  // Clear any legacy localStorage fast-cache so disabled Dark Mode never leaks onto pages
  try {
    if (isTopFrame) localStorage.removeItem(FAST_CACHE_KEY);
  } catch {}

  async function loadAndApply() {
    try {
      const res = await chrome.storage.local.get(STORAGE_KEY);
      const saved = res[STORAGE_KEY] || {};
      const shouldMigrateShortcut =
        !saved.shortcutMigratedToCmdD &&
        (!saved.shortcut || saved.shortcut.label === 'Alt+Shift+D');
      currentConfig = {
        ...DEFAULT_CONFIG,
        ...saved,
        shortcut: shouldMigrateShortcut
          ? { ...DEFAULT_CONFIG.shortcut }
          : { ...DEFAULT_CONFIG.shortcut, ...(saved.shortcut || {}) },
        shortcutMigratedToCmdD: true,
        siteRules: { ...(saved.siteRules || {}) },
        pageRules: { ...(saved.pageRules || {}) },
        sitePrefs: { ...(saved.sitePrefs || {}) }
      };
      if (shouldMigrateShortcut) {
        chrome.storage.local.set({ [STORAGE_KEY]: currentConfig }).catch(() => {});
      }

      // Check native dark mode once body exists (if not already applied)
      const checkNative = () => {
        if (!currentlyApplied) {
          isNativeDark = detectNativeDarkMode();
        }
        refreshDarkMode();
      };

      if (document.readyState === 'loading') {
        refreshDarkMode();
        document.addEventListener('DOMContentLoaded', () => {
          if (!currentlyApplied) {
            isNativeDark = detectNativeDarkMode();
            refreshDarkMode();
          }
        }, { once: true });
      } else {
        checkNative();
      }
    } catch {
      // Extension context invalidated
    }
  }

  loadAndApply();
  window.addEventListener('__ar_dm_resync', loadAndApply);

  // Live instant reaction to storage changes from popup, shortcut, or other tabs
  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === 'local' && changes[STORAGE_KEY]) {
        const next = changes[STORAGE_KEY].newValue || {};
        currentConfig = {
          ...DEFAULT_CONFIG,
          ...next,
          shortcut: { ...DEFAULT_CONFIG.shortcut, ...(next.shortcut || {}) },
          siteRules: { ...(next.siteRules || {}) },
          pageRules: { ...(next.pageRules || {}) },
          sitePrefs: { ...(next.sitePrefs || {}) }
        };
        refreshDarkMode();
      }
    });
  } catch {}

  // Follow OS color-scheme changes
  try {
    if (window.matchMedia) {
      window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
        if (currentConfig.followSystem) refreshDarkMode();
      });
    }
  } catch {}

  // Resume cleanly when a background tab becomes visible again
  document.addEventListener('visibilitychange', () => {
    if (document.hidden || !currentlyApplied || currentConfig.mode === 'dim' || currentConfig.mode === 'invert') return;
    if (needsSheetSyncOnVisible) {
      needsSheetSyncOnVisible = false;
      syncStylesheetOverrides(document, currentConfig.mode !== 'charcoal');
    }
    if (needsRescanOnVisible || pendingElements.size > 0 || pendingClassChecks.size > 0) {
      needsRescanOnVisible = false;
      rescanPage(false, false);
    }
  });

  // ---- Toast Notification ----

  function showToast(message) {
    if (!isTopFrame || !document.body) return;
    let toast = document.getElementById(TOAST_ID);
    if (!toast) {
      toast = document.createElement('div');
      toast.id = TOAST_ID;
      Object.assign(toast.style, {
        position: 'fixed',
        bottom: '20px',
        right: '20px',
        zIndex: '2147483647',
        padding: '9px 14px',
        borderRadius: '10px',
        background: 'rgba(15, 5, 30, 0.94)',
        color: '#ffffff',
        border: '1px solid rgba(0, 240, 255, 0.4)',
        boxShadow: '0 8px 24px rgba(0, 0, 0, 0.48)',
        fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
        fontSize: '12px',
        fontWeight: '600',
        letterSpacing: '0.2px',
        backdropFilter: 'blur(12px)',
        pointerEvents: 'none',
        opacity: '0',
        transform: 'translateY(6px)',
        transition: 'opacity 0.18s ease, transform 0.18s ease'
      });
      document.body.appendChild(toast);
    }
    toast.textContent = '';
    const msgStr = String(message || '');
    const statusMatch = msgStr.match(/\b(ON|OFF)\b/);
    if (statusMatch && typeof statusMatch.index === 'number') {
      const idx = statusMatch.index;
      const word = statusMatch[1];
      if (idx > 0) {
        toast.appendChild(document.createTextNode(msgStr.slice(0, idx)));
      }
      const badge = document.createElement('span');
      badge.textContent = word;
      badge.style.color = word === 'ON' ? '#4ade80' : '#f87171';
      badge.style.fontWeight = '700';
      toast.appendChild(badge);
      const after = msgStr.slice(idx + word.length);
      if (after) {
        toast.appendChild(document.createTextNode(after));
      }
    } else {
      toast.textContent = msgStr;
    }
    requestAnimationFrame(() => {
      toast.style.opacity = '1';
      toast.style.transform = 'translateY(0)';
    });
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      if (toast) {
        toast.style.opacity = '0';
        toast.style.transform = 'translateY(6px)';
      }
    }, 1500);
  }

  async function toggleCurrentSiteViaShortcut() {
    if (!currentConfig || !currentConfig.enabled) return;
    const hostKey = getHostKey();
    const pageKey = getPageKey();
    if (!hostKey) return;

    const mainDomain = getMainDomain(hostKey) || hostKey;
    const nextActive = !currentlyApplied;
    const updatedConfig = {
      ...currentConfig,
      siteRules: { ...(currentConfig.siteRules || {}) },
      pageRules: { ...(currentConfig.pageRules || {}) }
    };

    // Clear all page rules and subdomain rules under this primary domain
    for (const key of Object.keys(updatedConfig.pageRules)) {
      try {
        const parsed = new URL(key);
        const keyDomain = parsed.protocol === 'file:' ? 'local-file' : getMainDomain(parsed.hostname);
        if (keyDomain === mainDomain) {
          delete updatedConfig.pageRules[key];
        }
      } catch {}
    }
    for (const key of Object.keys(updatedConfig.siteRules)) {
      if (getMainDomain(key) === mainDomain || key.toLowerCase() === mainDomain) {
        delete updatedConfig.siteRules[key];
      }
    }

    if (!nextActive) {
      updatedConfig.siteRules[mainDomain] = 'off';
    } else if (!updatedConfig.applyAll || isNativeDark) {
      updatedConfig.siteRules[mainDomain] = 'on';
    }

    currentConfig = updatedConfig;
    applyDarkMode(nextActive, resolveEffectiveConfig(updatedConfig));
    showToast(nextActive ? `Dark Mode: ON (${mainDomain})` : `Dark Mode: OFF (${mainDomain})`);

    try {
      await chrome.storage.local.set({ [STORAGE_KEY]: updatedConfig });
    } catch {}
  }

  function matchesShortcut(event, sc) {
    if (!sc || (!sc.code && !sc.key)) return false;
    if (!sc.ctrlKey && !sc.altKey && !sc.metaKey && !sc.shiftKey) return false;
    if (Boolean(event.ctrlKey) !== Boolean(sc.ctrlKey)) return false;
    if (Boolean(event.altKey) !== Boolean(sc.altKey)) return false;
    if (Boolean(event.shiftKey) !== Boolean(sc.shiftKey)) return false;
    if (Boolean(event.metaKey) !== Boolean(sc.metaKey)) return false;
    if (sc.code && event.code === sc.code) return true;
    if (sc.key && event.key && event.key.toUpperCase() === sc.key.toUpperCase()) return true;
    return false;
  }

  function handleUrlChanged() {
    const decision = evaluateShouldApply(currentConfig);
    if (decision.active !== currentlyApplied) {
      applyDarkMode(decision.active, currentConfig);
    } else if (currentlyApplied && currentConfig.mode !== 'dim') {
      // Same domain stays active across SPA page transition -> automatically rescan the new view!
      triggerNavigationRescan();
    }
  }

  // Customizable keyboard shortcut listener runs across all frames (main page + iframes/web apps)
  window.addEventListener('keydown', (e) => {
    if (e.repeat) return;
    if (!currentConfig || !currentConfig.enabled) return;
    if (matchesShortcut(e, currentConfig.shortcut)) {
      const tag = (e.target && e.target.tagName) ? e.target.tagName.toLowerCase() : '';
      const isEditable = tag === 'input' || tag === 'textarea' || (e.target && e.target.isContentEditable);
      if (isEditable && !e.altKey && !e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      e.stopPropagation();
      if (isTopFrame) {
        toggleCurrentSiteViaShortcut();
      } else {
        chrome.runtime.sendMessage({ type: 'darkmode-toggle-shortcut' }).catch(() => {});
      }
    }
  }, true);

  // Listen for force-sync and navigation messages in ALL frames (including email viewer iframes)
  try {
    chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
      if (!sender || sender.id !== chrome.runtime.id) return;
      if (!msg || !msg.type) return;
      if (msg.type === 'darkmode-force-sync') {
        loadAndApply().then(() => sendResponse({ ok: true, active: currentlyApplied }));
        return true;
      }
      if (msg.type === 'darkmode-page-navigated') {
        lastUrl = location.href;
        handleUrlChanged();
        sendResponse({ ok: true });
        return true;
      }
      if (!isTopFrame) return;
      if (msg.type === 'darkmode-ping') {
        sendResponse({ ok: true, active: currentlyApplied });
        return true;
      }
      if (msg.type === 'darkmode-toggle-shortcut') {
        toggleCurrentSiteViaShortcut().then(() => sendResponse({ ok: true, active: currentlyApplied }));
        return true;
      }
      if (msg.type === 'darkmode-show-toast' && msg.message) {
        showToast(String(msg.message));
        sendResponse({ ok: true });
        return true;
      }
      if (msg.type === 'darkmode-get-page-state') {
        const decision = evaluateShouldApply(currentConfig);
        sendResponse({
          active: currentlyApplied,
          source: decision.source,
          isNativeDark,
          hostKey: getHostKey(),
          pageKey: getPageKey()
        });
        return true;
      }
    });
  } catch {}

  if (isTopFrame) {
    const checkUrlChange = () => {
      if (location.href !== lastUrl) {
        lastUrl = location.href;
        handleUrlChanged();
      }
    };

    // Standard Chromium Navigation API catches EVERY main-world SPA navigation across isolated worlds!
    try {
      if (window.navigation && typeof window.navigation.addEventListener === 'function') {
        window.navigation.addEventListener('navigatesuccess', () => {
          lastUrl = location.href;
          handleUrlChanged();
        });
        window.navigation.addEventListener('currententrychange', checkUrlChange);
      }
    } catch {}

    window.addEventListener('popstate', checkUrlChange);
    window.addEventListener('hashchange', checkUrlChange);
  }
})();
