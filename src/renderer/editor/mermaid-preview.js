// Mermaid diagram previews for ```mermaid code blocks.
//
// Crepe's code block calls renderPreview(language, content, apply) whenever a
// block's text or language changes. We return cached SVG synchronously when we
// have it, otherwise render asynchronously and hand the result to apply().
//
// Notes:
// - Crepe runs previews through DOMPurify, which strips <foreignObject>, so
//   diagrams are rendered with SVG text labels (htmlLabels: false).
// - Diagrams are colored from the active app theme. Mermaid derives shades
//   from real colors, so we read the theme's CSS variables and pass hex values.
// - Mermaid is large; it's loaded on first use so documents without diagrams
//   don't pay for it.

const DARK_THEMES = new Set(['github-dark', 'night', 'dracula']);
const CACHE_LIMIT = 200;

let mermaidModule = null;
let configuredFor = null;
let renderQueue = Promise.resolve();
let renderCounter = 0;
const cache = new Map();

function loadMermaid() {
  if (!mermaidModule) {
    mermaidModule = import('mermaid').then((m) => m.default);
  }
  return mermaidModule;
}

function cssVar(name, fallback) {
  const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return value || fallback;
}

function parseHex(color) {
  const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(color.trim());
  if (!m) return null;
  let hex = m[1];
  if (hex.length === 3) hex = hex.split('').map((c) => c + c).join('');
  return [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16));
}

// Blend `b` into `a` by `amount` (0..1). Falls back to `a` for non-hex input.
function mix(a, b, amount) {
  const ca = parseHex(a);
  const cb = parseHex(b);
  if (!ca || !cb) return a;
  return '#' + ca.map((v, i) => Math.round(v + (cb[i] - v) * amount).toString(16).padStart(2, '0')).join('');
}

function currentThemeName() {
  return document.documentElement.getAttribute('data-theme') || 'github';
}

function buildConfig(themeName) {
  const dark = DARK_THEMES.has(themeName);
  const bg = cssVar('--bg-primary', dark ? '#0d1117' : '#ffffff');
  const surface = cssVar('--bg-secondary', dark ? '#161b22' : '#f6f8fa');
  const text = cssVar('--text-primary', dark ? '#c9d1d9' : '#333333');
  const textSecondary = cssVar('--text-secondary', dark ? '#8b949e' : '#777777');
  const border = cssVar('--border-color-strong', dark ? '#30363d' : '#dfe2e5');
  const accent = cssVar('--diagram-accent', cssVar('--accent-color', '#4183c4'));
  const fontFamily = cssVar('--font-body', '-apple-system, BlinkMacSystemFont, sans-serif');

  const nodeFill = mix(bg, accent, dark ? 0.2 : 0.1);
  const nodeBorder = mix(bg, accent, dark ? 0.65 : 0.55);
  const note = mix(bg, '#e3b341', dark ? 0.22 : 0.2);

  return {
    startOnLoad: false,
    securityLevel: 'strict',
    theme: 'base',
    darkMode: dark,
    fontFamily,
    htmlLabels: false,
    markdownAutoWrap: false,
    flowchart: { htmlLabels: false, curve: 'basis', padding: 14, useMaxWidth: true },
    sequence: {
      useMaxWidth: true,
      mirrorActors: false,
      actorMargin: 56,
      width: 132,
      height: 44,
      boxMargin: 8,
      messageMargin: 32,
      actorFontSize: 14,
      messageFontSize: 14,
      noteFontSize: 13
    },
    // Flat, softly rounded shapes to match the document styling
    themeCSS: `
      .node rect, .node polygon, .node circle, .node path, .actor, rect.actor,
      .cluster rect, .note, rect.note { filter: none !important; }
      .node rect, .cluster rect, rect.actor, rect.note, .labelBox { rx: 6px; ry: 6px; }
      .edgeLabel rect, .labelBkg { opacity: 1; }
    `,
    themeVariables: {
      darkMode: dark,
      background: bg,
      fontFamily,
      fontSize: '14px',
      primaryColor: nodeFill,
      primaryBorderColor: nodeBorder,
      primaryTextColor: text,
      secondaryColor: mix(bg, text, 0.06),
      secondaryBorderColor: border,
      secondaryTextColor: text,
      tertiaryColor: surface,
      tertiaryBorderColor: border,
      tertiaryTextColor: text,
      mainBkg: nodeFill,
      nodeBorder,
      nodeTextColor: text,
      textColor: text,
      titleColor: text,
      lineColor: textSecondary,
      edgeLabelBackground: bg,
      clusterBkg: mix(bg, text, dark ? 0.05 : 0.03),
      clusterBorder: border,
      actorBkg: nodeFill,
      actorBorder: nodeBorder,
      actorTextColor: text,
      actorLineColor: border,
      signalColor: text,
      signalTextColor: text,
      labelBoxBkgColor: nodeFill,
      labelBoxBorderColor: nodeBorder,
      labelTextColor: text,
      loopTextColor: text,
      activationBkgColor: surface,
      activationBorderColor: nodeBorder,
      sequenceNumberColor: bg,
      noteBkgColor: note,
      noteBorderColor: mix(bg, '#e3b341', 0.6),
      noteTextColor: text
    }
  };
}

function escapeHtml(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function errorPreview(err) {
  const message = (err && (err.message || err.str)) || String(err);
  // First line is the useful part; mermaid appends an ASCII-art pointer.
  const summary = message.split('\n').filter(Boolean).slice(0, 3).join('\n');
  return `<div class="mermaid-preview mermaid-error"><div class="mermaid-error-title">Diagram error</div><pre>${escapeHtml(summary)}</pre></div>`;
}

function cacheKey(themeName, code) {
  return `${themeName}\u0000${code}`;
}

function remember(key, html) {
  cache.set(key, html);
  if (cache.size > CACHE_LIMIT) {
    cache.delete(cache.keys().next().value);
  }
}

// Mermaid keeps global config, so renders run one at a time.
function renderDiagram(code, themeName) {
  const task = renderQueue.then(async () => {
    const key = cacheKey(themeName, code);
    if (cache.has(key)) return cache.get(key);

    const mermaid = await loadMermaid();
    if (configuredFor !== themeName) {
      mermaid.initialize(buildConfig(themeName));
      configuredFor = themeName;
    }

    let html;
    const id = `stoodio-mermaid-${++renderCounter}`;
    try {
      await mermaid.parse(code);
      const { svg } = await mermaid.render(id, code);
      html = `<div class="mermaid-preview">${svg}</div>`;
    } catch (err) {
      html = errorPreview(err);
    } finally {
      // Mermaid leaves a scratch container behind when rendering fails
      document.getElementById(`d${id}`)?.remove();
      document.getElementById(id)?.remove();
    }
    remember(key, html);
    return html;
  });
  renderQueue = task.catch(() => {});
  return task;
}

/**
 * Crepe renderPreview hook for mermaid blocks.
 * Returns HTML (cached), null (empty block → no preview), or undefined
 * (async; apply() is called when the diagram is ready).
 */
export function renderMermaidPreview(content, apply) {
  const code = content.trim();
  if (!code) return null;

  const themeName = currentThemeName();
  const key = cacheKey(themeName, code);
  if (cache.has(key)) return cache.get(key);

  renderDiagram(code, themeName).then(apply, (err) => apply(errorPreview(err)));
  return undefined;
}

/** Render (or fetch from cache) the SVG for a diagram — used by HTML export. */
export function getMermaidSvg(content) {
  const code = content.trim();
  if (!code) return Promise.resolve('');
  return renderDiagram(code, currentThemeName());
}

/**
 * Pre-render diagrams for the current theme so a redraw after a theme
 * change swaps colors instantly instead of flashing a loading state.
 */
export async function prerenderMermaid(sources) {
  const themeName = currentThemeName();
  await Promise.all(sources.map((src) => src.trim()).filter(Boolean).map((code) => renderDiagram(code, themeName)));
}
