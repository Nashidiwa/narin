import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { z } from "zod/v4";
import {
  DEFAULT_SOURCE_URL,
  SystemClock,
  TaskStatus,
  ValidationError,
  redactSecrets,
  type Clock,
  type DashboardTelemetryEvent,
  type DashboardUiPort,
  type DbSession,
  type Logger,
  type NarinConfig
} from "../../shared/index.ts";
import { type HealthTelemetry, type WalWatchdog } from "../01-runtime-and-storage/index.ts";

function redactTelemetryValue(value: unknown, depth = 0): unknown {
  if (depth > 8) {
    return "[TRUNCATED]";
  }
  if (typeof value === "string") {
    return redactSecrets(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactTelemetryValue(item, depth + 1));
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = redactTelemetryValue(v, depth + 1);
    }
    return out;
  }
  return value;
}

export const DASHBOARD_CSP = "default-src 'self'; script-src 'self'; object-src 'none'; frame-ancestors 'none'";
export const MAX_ALLOWED_STATIC_BUNDLE_BYTES = 153_600;
export const DEFAULT_SSE_HEARTBEAT_MS = 15_000;
export const DEFAULT_MAX_SSE_CLIENTS = 8;
export const GUIDE_SLUG_PATTERN = /^[a-z0-9-]{1,64}$/;

const VALID_LOCALES = new Set(["en", "vi"] as const);
const ALLOWED_EVENT_TYPES = new Set(["task_state", "quota_pool", "wal_health", "heartbeat"]);
const SAFE_HREF_RE = /^(?:https?:\/\/|\/(?!\/))[^\s"'<>]+$/;

const I18nDictionarySchema = z.record(
  z.string(),
  z.union([z.string(), z.record(z.string(), z.string())])
);

const StatusCountRowSchema = z.object({
  status: z.string(),
  cnt: z.number().int().nonnegative()
});

const AccountSummaryRowSchema = z.object({
  account_id: z.string().min(1),
  label: z.string().min(1),
  provider: z.string().min(1),
  status: z.string().min(1),
  cooldown_until: z.number().int().nonnegative()
});

export type DashboardLocale = "en" | "vi";

export type DashboardTelemetrySnapshot = {
  readonly emittedAtMs: number;
  readonly workerConnected: boolean;
  readonly tasksByStatus: Record<TaskStatus, number>;
  readonly accounts: ReadonlyArray<{
    readonly account_id: string;
    readonly label: string;
    readonly provider: string;
    readonly status: string;
    readonly cooldown_until: number;
  }>;
  readonly walBytes: number;
  readonly oomKillDelta: number;
  readonly rssBytes: number;
};

export type CreateDashboardUiOptions = {
  readonly enabled?: boolean;
  readonly config?: NarinConfig;
  readonly defaultLocale?: DashboardLocale;
  readonly maxStaticBundleBytes?: number;
  readonly sseHeartbeatMs?: number;
  readonly maxSseClients?: number;
  readonly i18nDir?: string;
  readonly guidesDir?: string;
  readonly sourceUrl?: string;
  readonly appVersion?: string;
  readonly gitCommit?: string;
  readonly session?: DbSession;
  readonly walWatchdog?: WalWatchdog;
  readonly healthTelemetry?: HealthTelemetry;
  readonly outboundBridge?: {
    isWorkerConnected(workerId?: string): boolean;
  };
  readonly clock?: Clock;
  readonly logger?: Logger;
};

function resolveDefaultI18nDir(): string {
  const fromModule = path.resolve(import.meta.dirname, "../../../assets/dashboard/i18n");
  if (fs.existsSync(fromModule)) {
    return fromModule;
  }
  return path.resolve(process.cwd(), "assets/dashboard/i18n");
}

function resolveDefaultGuidesDir(): string {
  const fromModule = path.resolve(import.meta.dirname, "../../../guides");
  if (fs.existsSync(fromModule)) {
    return fromModule;
  }
  return path.resolve(process.cwd(), "guides");
}

function escapeHtml(raw: string): string {
  return raw
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("\"", "&quot;")
    .replaceAll("'", "&#39;");
}

function emptyTaskCounts(): Record<TaskStatus, number> {
  return {
    QUEUED: 0,
    RUNNING: 0,
    SLEEPING_QUOTA: 0,
    RECONCILING: 0,
    CRASHED_UNKNOWN: 0,
    QUARANTINED_MANUAL: 0,
    VETO_BLOCKING: 0,
    COMPLETED: 0,
    FAILED: 0
  };
}

function hasLexicalTraversal(raw: string): boolean {
  return (
    raw.length === 0 ||
    raw.includes("..") ||
    raw.includes("/") ||
    raw.includes("\\") ||
    raw.includes("\0") ||
    raw.includes("%")
  );
}

function setSecurityHeaders(res: ServerResponse, sourceUrl: string, extra: Record<string, string> = {}): void {
  res.setHeader("Content-Security-Policy", DASHBOARD_CSP);
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Link", `<${sourceUrl}>; rel="source"`);
  for (const [key, val] of Object.entries(extra)) {
    res.setHeader(key, val);
  }
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  sourceUrl: string,
  extraHeaders: Record<string, string> = {}
): void {
  if (res.writableEnded || res.destroyed) {
    return;
  }
  setSecurityHeaders(res, sourceUrl, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...extraHeaders
  });
  res.writeHead(status);
  res.end(JSON.stringify(body));
}

function sendTextResponse(
  res: ServerResponse,
  status: number,
  contentType: string,
  body: string,
  sourceUrl: string,
  cacheControl = "no-store"
): void {
  if (res.writableEnded || res.destroyed) {
    return;
  }
  setSecurityHeaders(res, sourceUrl, {
    "Content-Type": contentType,
    "Cache-Control": cacheControl
  });
  res.writeHead(status);
  res.end(body);
}

function formatInlineMarkdown(escapedLine: string): string {
  // Replace inline code spans first so markers inside code are preserved verbatim.
  const codeSpans: string[] = [];
  let text = escapedLine.replace(/`([^`]+)`/g, (_m, code: string) => {
    const idx = codeSpans.length;
    codeSpans.push(`<code>${code}</code>`);
    return `\u0000CODE${idx}\u0000`;
  });

  // Links [label](href) -- strictly permit http(s):// or root-relative / paths.
  text = text.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_m, label: string, rawHref: string) => {
    const unescapedHref = rawHref
      .replaceAll("&amp;", "&")
      .replaceAll("&quot;", "\"")
      .replaceAll("&#39;", "'")
      .trim();
    if (!SAFE_HREF_RE.test(unescapedHref)) {
      return label;
    }
    return `<a href="${escapeHtml(unescapedHref)}" rel="noopener noreferrer">${label}</a>`;
  });

  text = text.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  text = text.replace(/\*([^*]+)\*/g, "<em>$1</em>");

  for (let i = 0; i < codeSpans.length; i += 1) {
    text = text.replace(`\u0000CODE${i}\u0000`, codeSpans[i]!);
  }
  return text;
}

/**
 * Renders Markdown to strictly sanitized HTML (escaping all raw tags/attributes beforehand).
 */
export function renderSanitizedGuideHtml(
  markdown: string,
  meta: {
    readonly title: string;
    readonly locale: DashboardLocale;
    readonly sourceUrl: string;
    readonly appVersion: string;
    readonly gitCommit: string;
    readonly backLabel?: string;
  }
): string {
  const lines = markdown.replaceAll("\r\n", "\n").split("\n");
  const out: string[] = [];
  let inCodeBlock = false;
  let listMode: "ul" | "ol" | null = null;
  let paragraphLines: string[] = [];

  const flushParagraph = (): void => {
    if (paragraphLines.length > 0) {
      out.push(`<p>${formatInlineMarkdown(escapeHtml(paragraphLines.join(" ")))}</p>`);
      paragraphLines = [];
    }
  };

  const closeList = (): void => {
    if (listMode !== null) {
      out.push(`</${listMode}>`);
      listMode = null;
    }
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith("```")) {
      flushParagraph();
      closeList();
      if (!inCodeBlock) {
        inCodeBlock = true;
        out.push("<pre><code>");
      } else {
        inCodeBlock = false;
        out.push("</code></pre>");
      }
      continue;
    }

    if (inCodeBlock) {
      out.push(`${escapeHtml(line)}\n`);
      continue;
    }

    if (trimmed.length === 0) {
      flushParagraph();
      closeList();
      continue;
    }

    if (/^---+$/.test(trimmed)) {
      flushParagraph();
      closeList();
      out.push("<hr>");
      continue;
    }

    const headingMatch = /^(#{1,6})\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      flushParagraph();
      closeList();
      const level = headingMatch[1]!.length;
      out.push(`<h${level}>${formatInlineMarkdown(escapeHtml(headingMatch[2]!))}</h${level}>`);
      continue;
    }

    if (trimmed.startsWith("> ")) {
      flushParagraph();
      closeList();
      out.push(`<blockquote><p>${formatInlineMarkdown(escapeHtml(trimmed.slice(2)))}</p></blockquote>`);
      continue;
    }

    const ulMatch = /^[-*]\s+(.+)$/.exec(trimmed);
    if (ulMatch) {
      flushParagraph();
      if (listMode !== "ul") {
        closeList();
        listMode = "ul";
        out.push("<ul>");
      }
      out.push(`<li>${formatInlineMarkdown(escapeHtml(ulMatch[1]!))}</li>`);
      continue;
    }

    const olMatch = /^\d+\.\s+(.+)$/.exec(trimmed);
    if (olMatch) {
      flushParagraph();
      if (listMode !== "ol") {
        closeList();
        listMode = "ol";
        out.push("<ol>");
      }
      out.push(`<li>${formatInlineMarkdown(escapeHtml(olMatch[1]!))}</li>`);
      continue;
    }

    closeList();
    paragraphLines.push(trimmed);
  }

  flushParagraph();
  closeList();
  if (inCodeBlock) {
    out.push("</code></pre>");
  }

  const safeTitle = escapeHtml(meta.title);
  const safeSourceUrl = escapeHtml(meta.sourceUrl);
  const safeVersion = escapeHtml(meta.appVersion);
  const safeCommit = escapeHtml(meta.gitCommit);
  const backLabel = escapeHtml(meta.backLabel ?? "Back to Dashboard");

  return [
    "<!doctype html>",
    `<html lang="${meta.locale}">`,
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${safeTitle} - Narin</title>`,
    '<link rel="stylesheet" href="/dashboard/style.css">',
    "</head>",
    "<body>",
    '<main class="shell guide-page">',
    '<nav class="guide-nav">',
    `<a class="pill-link" href="/dashboard">${backLabel}</a>`,
    `<span class="badge">v${safeVersion} (${safeCommit})</span>`,
    "</nav>",
    `<article class="panel guide-article">${out.join("\n")}</article>`,
    '<footer class="agpl-footer">',
    "<span>Copyright (C) 2026 Nashidiwa. GNU AGPL-3.0-or-later (Section 5(d) &amp; Section 13). NO WARRANTY; you may convey verbatim or modified copies under GNU AGPL-3.0-or-later.</span>",
    '<a href="/source">/source</a>',
    '<a href="/license">/license</a>',
    `<a href="${safeSourceUrl}" rel="noopener noreferrer">${safeSourceUrl}</a>`,
    "</footer>",
    "</main>",
    "</body>",
    "</html>"
  ].join("\n");
}

function buildStaticHtmlShell(meta: {
  readonly defaultLocale: DashboardLocale;
  readonly sourceUrl: string;
  readonly appVersion: string;
  readonly gitCommit: string;
}): string {
  const safeSourceUrl = escapeHtml(meta.sourceUrl);
  const safeVersion = escapeHtml(meta.appVersion);
  const safeCommit = escapeHtml(meta.gitCommit);

  return [
    "<!doctype html>",
    `<html lang="${meta.defaultLocale}" data-default-locale="${meta.defaultLocale}">`,
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    "<title>Narin Companion Telemetry</title>",
    '<link rel="stylesheet" href="/dashboard/style.css">',
    '<script src="/dashboard/app.js" defer></script>',
    "</head>",
    "<body>",
    '<main class="shell">',
    '<header class="topbar">',
    '<div>',
    '<h1 data-i18n="appTitle">Narin Companion Telemetry</h1>',
    '<p class="subtitle" data-i18n="appSubtitle">Read-only local status, quota pool, WAL health, and operator guides (v1.0.0)</p>',
    "</div>",
    '<div class="controls">',
    '<span class="locale-label" data-i18n="localeLabel">Language</span>',
    '<button type="button" class="lang-btn" data-locale="en" data-i18n="localeEn">EN</button>',
    '<button type="button" class="lang-btn" data-locale="vi" data-i18n="localeVi">VI</button>',
    "</div>",
    "</header>",
    '<section class="notice-banner" data-i18n="readOnlyNotice">Read-only companion view on loopback/Tailscale. Approvals and commands run via CLI, Discord, or authenticated /api/commands.</section>',
    '<section class="status-strip">',
    '<div class="metric-card"><span class="metric-label" data-i18n="sseStatusLabel">SSE Stream</span><strong id="sse-status" data-i18n="sseConnecting">Connecting...</strong></div>',
    '<div class="metric-card"><span class="metric-label" data-i18n="workerStatusLabel">Workstation Bridge</span><strong id="worker-status" data-i18n="workerOffline">Offline</strong></div>',
    '<div class="metric-card"><span class="metric-label" data-i18n="walBytesLabel">WAL Size (bytes)</span><strong id="wal-bytes">0</strong></div>',
    '<div class="metric-card"><span class="metric-label" data-i18n="oomDeltaLabel">OOM Kill Delta</span><strong id="oom-delta">0</strong></div>',
    '<div class="metric-card"><span class="metric-label" data-i18n="rssMbLabel">Process RSS (MB)</span><strong id="rss-mb">0</strong></div>',
    '<div class="metric-card"><span class="metric-label" data-i18n="lastUpdateLabel">Last Update</span><strong id="last-update">-</strong></div>',
    "</section>",
    '<section class="grid-two">',
    '<article class="panel"><h2 data-i18n="sectionTasks">Task States</h2><ul id="task-states" class="kv-list"></ul></article>',
    '<article class="panel"><h2 data-i18n="sectionQuota">Quota Pool &amp; Accounts</h2><ul id="quota-accounts" class="kv-list"></ul></article>',
    "</section>",
    '<section class="grid-two">',
    '<article class="panel"><h2 data-i18n="sectionGuides">Operator Guides</h2><ul id="guide-links" class="guide-list">',
    `<li><a href="/dashboard/guides/${meta.defaultLocale}/quickstart" data-slug="quickstart" data-i18n="guideQuickstart">Quickstart &amp; Loopback Access</a></li>`,
    `<li><a href="/dashboard/guides/${meta.defaultLocale}/operations" data-slug="operations" data-i18n="guideOperations">Operator Commands &amp; Deploys</a></li>`,
    `<li><a href="/dashboard/guides/${meta.defaultLocale}/security-and-taint" data-slug="security-and-taint" data-i18n="guideSecurity">Security, Taint &amp; AGPL-3.0</a></li>`,
    "</ul></article>",
    '<article class="panel"><h2 data-i18n="sectionEvents">Live Telemetry Feed</h2><ul id="event-feed" class="event-list"></ul></article>',
    "</section>",
    '<footer class="agpl-footer">',
    `<span data-i18n="footerLicense">Copyright (C) 2026 Nashidiwa. Licensed under GNU AGPL-3.0-or-later (Section 5(d) &amp; Section 13 source offer). NO WARRANTY; you may convey under GNU AGPL-3.0-or-later.</span>`,
    `<span class="badge">v${safeVersion} (${safeCommit})</span>`,
    '<a href="/source" data-i18n="footerSourceLink">Source Offer (/source)</a>',
    '<a href="/license" data-i18n="footerLicenseLink">Full License (/license)</a>',
    `<a href="${safeSourceUrl}" rel="noopener noreferrer" data-i18n="footerUpstreamLink">Upstream Repository</a>`,
    "</footer>",
    "</main>",
    "</body>",
    "</html>"
  ].join("\n");
}

function buildStaticCss(): string {
  return `:root{--bg:#0b1116;--panel:#121b22;--border:#23323f;--text:#e6edf3;--muted:#8b9eb0;--accent:#2dd4bf;--warn:#f59e0b;--danger:#ef4444;--mono:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--text);font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;line-height:1.5}
.shell{max-width:1100px;margin:0 auto;padding:20px 16px 36px;display:flex;flex-direction:column;gap:16px}
.topbar{display:flex;justify-content:space-between;align-items:flex-start;gap:16px;flex-wrap:wrap;border-bottom:1px solid var(--border);padding-bottom:12px}
h1{margin:0;font-size:1.35rem;letter-spacing:-0.01em}
h2{margin:0 0 10px;font-size:1rem;color:var(--accent)}
.subtitle{margin:4px 0 0;color:var(--muted);font-size:0.9rem}
.controls{display:flex;align-items:center;gap:8px}
.locale-label{color:var(--muted);font-size:0.85rem}
.lang-btn,.pill-link{background:var(--panel);color:var(--text);border:1px solid var(--border);border-radius:6px;padding:5px 10px;cursor:pointer;font-size:0.85rem;text-decoration:none}
.lang-btn[aria-pressed="true"]{border-color:var(--accent);color:var(--accent)}
.notice-banner{background:#102229;border:1px solid #1e4b53;border-radius:8px;padding:10px 12px;font-size:0.88rem;color:#b7ece4}
.status-strip{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:10px}
.metric-card,.panel{background:var(--panel);border:1px solid var(--border);border-radius:8px;padding:12px}
.metric-label{display:block;font-size:0.78rem;color:var(--muted);margin-bottom:4px}
.metric-card strong{font-family:var(--mono);font-size:1.05rem}
.grid-two{display:grid;grid-template-columns:repeat(auto-fit,minmax(320px,1fr));gap:14px}
.kv-list,.guide-list,.event-list{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:6px;font-size:0.88rem}
.kv-item{display:flex;justify-content:space-between;gap:8px;padding:4px 0;border-bottom:1px dashed #1d2a35;font-family:var(--mono)}
.guide-list a,.agpl-footer a,.guide-article a{color:var(--accent);text-decoration:none}
.guide-list a:hover,.agpl-footer a:hover,.guide-article a:hover{text-decoration:underline}
.event-item{font-family:var(--mono);font-size:0.8rem;color:var(--muted);padding:4px 6px;background:#0d151b;border-radius:4px}
.agpl-footer{margin-top:8px;padding-top:12px;border-top:1px solid var(--border);display:flex;flex-wrap:wrap;gap:12px;align-items:center;font-size:0.82rem;color:var(--muted)}
.badge{font-family:var(--mono);font-size:0.78rem;background:#16232d;border:1px solid var(--border);border-radius:4px;padding:2px 6px}
.guide-nav{display:flex;justify-content:space-between;align-items:center}
.guide-article pre{background:#090e12;border:1px solid var(--border);padding:10px;border-radius:6px;overflow-x:auto;font-family:var(--mono);font-size:0.84rem}
.guide-article code{font-family:var(--mono);background:#17222b;padding:1px 4px;border-radius:3px}
.guide-article pre code{background:transparent;padding:0}
.guide-article blockquote{margin:10px 0;padding:6px 12px;border-left:3px solid var(--accent);background:#0f1920;color:#cbd5e1}`;
}

function buildStaticAppJs(): string {
  return `(function(){
  "use strict";
  var doc=document;
  var root=doc.documentElement;
  var currentLocale=root.getAttribute("data-default-locale")==="vi"?"vi":"en";
  var dict={};
  var sseEl=doc.getElementById("sse-status");
  var workerEl=doc.getElementById("worker-status");
  var walEl=doc.getElementById("wal-bytes");
  var oomEl=doc.getElementById("oom-delta");
  var rssEl=doc.getElementById("rss-mb");
  var updateEl=doc.getElementById("last-update");
  var tasksEl=doc.getElementById("task-states");
  var accountsEl=doc.getElementById("quota-accounts");
  var feedEl=doc.getElementById("event-feed");
  var lastSnapshot=null;

  function setText(el,val){if(el){el.textContent=String(val);}}
  function clearChildren(el){while(el&&el.firstChild){el.removeChild(el.firstChild);}}
  function t(key,fallback){return typeof dict[key]==="string"?dict[key]:fallback;}

  function renderSnapshot(snap){
    if(!snap||typeof snap!=="object"){return;}
    lastSnapshot=snap;
    setText(workerEl,snap.workerConnected?t("workerConnected","Connected"):t("workerOffline","Offline"));
    setText(walEl,typeof snap.walBytes==="number"?snap.walBytes:0);
    setText(oomEl,typeof snap.oomKillDelta==="number"?snap.oomKillDelta:0);
    var rssMb=typeof snap.rssBytes==="number"?(snap.rssBytes/(1024*1024)).toFixed(2):"0.00";
    setText(rssEl,rssMb);
    if(typeof snap.emittedAtMs==="number"){setText(updateEl,new Date(snap.emittedAtMs).toISOString());}

    if(tasksEl&&snap.tasksByStatus&&typeof snap.tasksByStatus==="object"){
      clearChildren(tasksEl);
      var stateLabels=dict.taskStates&&typeof dict.taskStates==="object"?dict.taskStates:{};
      var keys=Object.keys(snap.tasksByStatus);
      for(var i=0;i<keys.length;i+=1){
        var k=keys[i];
        var li=doc.createElement("li");
        li.className="kv-item";
        var label=doc.createElement("span");
        setText(label,typeof stateLabels[k]==="string"?stateLabels[k]:k);
        var count=doc.createElement("strong");
        setText(count,snap.tasksByStatus[k]);
        li.appendChild(label);
        li.appendChild(count);
        tasksEl.appendChild(li);
      }
    }

    if(accountsEl){
      clearChildren(accountsEl);
      var accts=Array.isArray(snap.accounts)?snap.accounts:[];
      if(accts.length===0){
        var emptyLi=doc.createElement("li");
        emptyLi.className="event-item";
        setText(emptyLi,t("noAccountsLabel","No quota accounts recorded yet."));
        accountsEl.appendChild(emptyLi);
      }else{
        for(var j=0;j<accts.length;j+=1){
          var a=accts[j];
          var row=doc.createElement("li");
          row.className="kv-item";
          var left=doc.createElement("span");
          setText(left,String(a.label||a.account_id)+" ("+String(a.provider||"")+")");
          var right=doc.createElement("strong");
          setText(right,String(a.status||""));
          row.appendChild(left);
          row.appendChild(right);
          accountsEl.appendChild(row);
        }
      }
    }
  }

  function appendEventLine(type,payload,emittedAtMs){
    if(!feedEl){return;}
    var li=doc.createElement("li");
    li.className="event-item";
    var ts=typeof emittedAtMs==="number"?new Date(emittedAtMs).toISOString():new Date().toISOString();
    setText(li,ts+" ["+type+"] "+JSON.stringify(payload||{}));
    feedEl.insertBefore(li,feedEl.firstChild);
    while(feedEl.childNodes.length>25){feedEl.removeChild(feedEl.lastChild);}
    setText(updateEl,ts);
  }

  function applyTranslations(nextLocale,nextDict){
    currentLocale=nextLocale;
    dict=nextDict||{};
    root.setAttribute("lang",nextLocale);
    var nodes=doc.querySelectorAll("[data-i18n]");
    for(var i=0;i<nodes.length;i+=1){
      var el=nodes[i];
      var key=el.getAttribute("data-i18n");
      if(key&&typeof dict[key]==="string"){setText(el,dict[key]);}
    }
    var guideAnchors=doc.querySelectorAll("#guide-links a[data-slug]");
    for(var j=0;j<guideAnchors.length;j+=1){
      var a=guideAnchors[j];
      var slug=a.getAttribute("data-slug");
      if(slug){a.setAttribute("href","/dashboard/guides/"+nextLocale+"/"+slug);}
    }
    var btns=doc.querySelectorAll(".lang-btn[data-locale]");
    for(var k=0;k<btns.length;k+=1){
      var btn=btns[k];
      btn.setAttribute("aria-pressed",btn.getAttribute("data-locale")===nextLocale?"true":"false");
    }
    if(lastSnapshot){renderSnapshot(lastSnapshot);}
  }

  function loadLocale(locale){
    fetch("/dashboard/i18n/"+encodeURIComponent(locale),{headers:{Accept:"application/json"}})
      .then(function(res){return res.ok?res.json():Promise.reject(new Error("i18n HTTP "+res.status));})
      .then(function(data){applyTranslations(locale,data);})
      .catch(function(){});
  }

  var langButtons=doc.querySelectorAll(".lang-btn[data-locale]");
  for(var b=0;b<langButtons.length;b+=1){
    langButtons[b].addEventListener("click",function(ev){
      var target=ev.currentTarget;
      var loc=target&&target.getAttribute("data-locale");
      if(loc==="en"||loc==="vi"){loadLocale(loc);}
    });
  }

  loadLocale(currentLocale);

  if(typeof EventSource==="function"){
    var es=new EventSource("/dashboard/events");
    es.onopen=function(){setText(sseEl,t("sseConnected","Connected"));};
    es.onerror=function(){setText(sseEl,t("sseDisconnected","Disconnected (reconnecting)"));};
    es.addEventListener("snapshot",function(ev){
      setText(sseEl,t("sseConnected","Connected"));
      try{renderSnapshot(JSON.parse(ev.data));}catch(_e){}
    });
    var eventTypes=["task_state","quota_pool","wal_health","heartbeat"];
    for(var e=0;e<eventTypes.length;e+=1){
      (function(evtName){
        es.addEventListener(evtName,function(ev){
          try{
            var msg=JSON.parse(ev.data);
            appendEventLine(evtName,msg.payload,msg.emittedAtMs);
            if(evtName==="wal_health"&&msg.payload){
              if(typeof msg.payload.walBytes==="number"){setText(walEl,msg.payload.walBytes);}
              if(typeof msg.payload.oomKillDelta==="number"){setText(oomEl,msg.payload.oomKillDelta);}
            }
          }catch(_err){}
        });
      })(eventTypes[e]);
    }
  }
})();`;
}

/**
 * Creates the FORK-9 Option A / ADR-0023 static EN/VI companion micro-UI and read-only SSE telemetry port.
 */
export function createDashboardUi(options: CreateDashboardUiOptions = {}): DashboardUiPort {
  const configDash = options.config?.ui.dashboard;
  const enabled = options.enabled ?? configDash?.enabled ?? true;
  const defaultLocale: DashboardLocale = options.defaultLocale ?? configDash?.defaultLocale ?? "en";
  const maxStaticBundleBytes =
    options.maxStaticBundleBytes ?? configDash?.maxStaticBundleBytes ?? MAX_ALLOWED_STATIC_BUNDLE_BYTES;
  if (
    !Number.isInteger(maxStaticBundleBytes) ||
    maxStaticBundleBytes < 1024 ||
    maxStaticBundleBytes > MAX_ALLOWED_STATIC_BUNDLE_BYTES
  ) {
    throw new ValidationError(
      `maxStaticBundleBytes must be an integer between 1024 and ${MAX_ALLOWED_STATIC_BUNDLE_BYTES}, got ${String(maxStaticBundleBytes)}`
    );
  }

  const sseHeartbeatMs = Math.max(
    1000,
    Math.min(60_000, options.sseHeartbeatMs ?? configDash?.sseHeartbeatMs ?? DEFAULT_SSE_HEARTBEAT_MS)
  );
  const maxSseClients = Math.max(
    1,
    Math.min(32, options.maxSseClients ?? configDash?.maxSseClients ?? DEFAULT_MAX_SSE_CLIENTS)
  );
  const sourceUrl = options.sourceUrl ?? options.config?.mcp.sourceUrl ?? DEFAULT_SOURCE_URL;
  const sourceUrlCheck = z.url({ protocol: /^https?$/ }).safeParse(sourceUrl);
  if (!sourceUrlCheck.success) {
    throw new ValidationError(`Invalid dashboard sourceUrl: expected http(s) URL`);
  }
  const appVersion = options.appVersion ?? "1.0.0";
  const gitCommit = options.gitCommit ?? "unknown";
  const i18nDir = options.i18nDir ?? resolveDefaultI18nDir();
  const guidesDir = options.guidesDir ?? resolveDefaultGuidesDir();
  const clock = options.clock ?? new SystemClock();
  const logger = options.logger;

  const htmlShell = buildStaticHtmlShell({
    defaultLocale,
    sourceUrl,
    appVersion,
    gitCommit
  });
  const cssBundle = buildStaticCss();
  const appJsBundle = buildStaticAppJs();

  const totalBundleBytes =
    Buffer.byteLength(htmlShell, "utf8") +
    Buffer.byteLength(cssBundle, "utf8") +
    Buffer.byteLength(appJsBundle, "utf8");
  if (totalBundleBytes > maxStaticBundleBytes) {
    throw new ValidationError(
      `Dashboard static shell bundle size (${totalBundleBytes} bytes) exceeds maxStaticBundleBytes (${maxStaticBundleBytes})`
    );
  }

  const sseClients = new Set<ServerResponse>();
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let disposed = false;

  const stopHeartbeatIfIdle = (): void => {
    if (sseClients.size === 0 && heartbeatTimer !== null) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  };

  const ensureHeartbeatRunning = (): void => {
    if (heartbeatTimer !== null || sseClients.size === 0 || disposed) {
      return;
    }
    heartbeatTimer = setInterval(() => {
      const frame = `: heartbeat ${clock.nowMs()}\n\n`;
      for (const client of [...sseClients]) {
        if (client.destroyed || client.writableEnded) {
          sseClients.delete(client);
          continue;
        }
        try {
          client.write(frame);
        } catch {
          sseClients.delete(client);
        }
      }
      stopHeartbeatIfIdle();
    }, sseHeartbeatMs);
    heartbeatTimer.unref?.();
  };

  const buildSnapshot = (): DashboardTelemetrySnapshot => {
    const nowMs = clock.nowMs();
    const tasksByStatus = emptyTaskCounts();
    let accounts: Array<{
      readonly account_id: string;
      readonly label: string;
      readonly provider: string;
      readonly status: string;
      readonly cooldown_until: number;
    }> = [];

    if (options.session) {
      try {
        options.session.withReadTx((tx) => {
          const rows = tx.prepare("SELECT status, COUNT(*) AS cnt FROM tasks GROUP BY status").all();
          for (const rawRow of rows) {
            const parsed = StatusCountRowSchema.safeParse(rawRow);
            if (parsed.success && parsed.data.status in tasksByStatus) {
              tasksByStatus[parsed.data.status as TaskStatus] = parsed.data.cnt;
            }
          }
          const acctRows = tx
            .prepare(
              "SELECT account_id, label, provider, status, cooldown_until FROM accounts ORDER BY priority ASC, last_used_at ASC"
            )
            .all();
          accounts = acctRows
            .map((r) => AccountSummaryRowSchema.safeParse(r))
            .filter((r) => r.success)
            .map((r) => r.data);
        });
      } catch (err) {
        logger?.warn("Failed reading telemetry snapshot from SQLite", {
          error: err instanceof Error ? err.message : String(err)
        });
      }
    }

    const walBytes = options.walWatchdog ? options.walWatchdog.getWalSizeBytes() : 0;
    const oomKillDelta = options.healthTelemetry
      ? options.healthTelemetry.inspect({ persist: false, nowMs }).oomKillDelta
      : 0;
    const workerConnected = options.outboundBridge ? options.outboundBridge.isWorkerConnected() : false;

    return {
      emittedAtMs: nowMs,
      workerConnected,
      tasksByStatus,
      accounts,
      walBytes,
      oomKillDelta,
      rssBytes: process.memoryUsage.rss()
    };
  };

  const handleGetShell = (_req: IncomingMessage, res: ServerResponse): void => {
    sendTextResponse(res, 200, "text/html; charset=utf-8", htmlShell, sourceUrl);
  };

  const handleGetCss = (_req: IncomingMessage, res: ServerResponse): void => {
    sendTextResponse(res, 200, "text/css; charset=utf-8", cssBundle, sourceUrl);
  };

  const handleGetJs = (_req: IncomingMessage, res: ServerResponse): void => {
    sendTextResponse(res, 200, "application/javascript; charset=utf-8", appJsBundle, sourceUrl);
  };

  const handleGetI18n = (_req: IncomingMessage, res: ServerResponse, params: Record<string, string>): void => {
    const locale = params["locale"] ?? "";
    if (hasLexicalTraversal(locale)) {
      sendJson(res, 403, { error: "Forbidden: invalid locale path" }, sourceUrl);
      return;
    }
    if (!VALID_LOCALES.has(locale as DashboardLocale)) {
      sendJson(res, 400, { error: `Unsupported locale "${locale}": expected en or vi` }, sourceUrl);
      return;
    }

    let canonicalRoot: string;
    try {
      canonicalRoot = fs.realpathSync(i18nDir);
    } catch {
      sendJson(res, 404, { error: "Dashboard i18n directory not found" }, sourceUrl);
      return;
    }

    const candidate = path.join(canonicalRoot, `${locale}.json`);
    let resolvedFile: string;
    try {
      resolvedFile = fs.realpathSync(candidate);
    } catch {
      sendJson(res, 404, { error: `Locale dictionary "${locale}" not found` }, sourceUrl);
      return;
    }

    if (!resolvedFile.startsWith(canonicalRoot + path.sep)) {
      sendJson(res, 403, { error: "Forbidden: i18n path escapes root" }, sourceUrl);
      return;
    }

    let stat: fs.Stats;
    try {
      stat = fs.statSync(resolvedFile);
    } catch {
      sendJson(res, 404, { error: `Locale dictionary "${locale}" unavailable` }, sourceUrl);
      return;
    }
    if (!stat.isFile()) {
      sendJson(res, 403, { error: "Forbidden: i18n target is not a file" }, sourceUrl);
      return;
    }

    const rawText = fs.readFileSync(resolvedFile, "utf8");
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawText);
    } catch {
      sendJson(res, 500, { error: `Malformed i18n JSON for "${locale}"` }, sourceUrl);
      return;
    }
    const validated = I18nDictionarySchema.safeParse(parsedJson);
    if (!validated.success) {
      sendJson(res, 500, { error: `Invalid i18n dictionary schema for "${locale}"` }, sourceUrl);
      return;
    }
    sendJson(res, 200, validated.data, sourceUrl);
  };

  const handleGetGuide = (_req: IncomingMessage, res: ServerResponse, params: Record<string, string>): void => {
    const locale = params["locale"] ?? "";
    const slug = params["slug"] ?? "";

    if (hasLexicalTraversal(locale) || hasLexicalTraversal(slug)) {
      sendJson(res, 403, { error: "Forbidden: path traversal rejected" }, sourceUrl);
      return;
    }
    if (!VALID_LOCALES.has(locale as DashboardLocale)) {
      sendJson(res, 400, { error: `Unsupported guide locale "${locale}": expected en or vi` }, sourceUrl);
      return;
    }
    if (!GUIDE_SLUG_PATTERN.test(slug)) {
      sendJson(res, 400, { error: `Invalid guide slug "${slug}": must match ^[a-z0-9-]{1,64}$` }, sourceUrl);
      return;
    }

    let canonicalGuidesRoot: string;
    let canonicalLocaleDir: string;
    try {
      canonicalGuidesRoot = fs.realpathSync(guidesDir);
      canonicalLocaleDir = fs.realpathSync(path.join(canonicalGuidesRoot, locale));
    } catch {
      sendJson(res, 404, { error: `Guide locale directory "${locale}" not found` }, sourceUrl);
      return;
    }

    if (!canonicalLocaleDir.startsWith(canonicalGuidesRoot + path.sep)) {
      sendJson(res, 403, { error: "Forbidden: guide locale escapes guides root" }, sourceUrl);
      return;
    }

    const candidate = path.join(canonicalLocaleDir, `${slug}.md`);
    let resolvedGuide: string;
    try {
      resolvedGuide = fs.realpathSync(candidate);
    } catch {
      sendJson(res, 404, { error: `Guide "${locale}/${slug}" not found` }, sourceUrl);
      return;
    }

    if (!resolvedGuide.startsWith(canonicalLocaleDir + path.sep)) {
      sendJson(res, 403, { error: "Forbidden: guide path escapes locale root" }, sourceUrl);
      return;
    }

    let stat: fs.Stats;
    try {
      stat = fs.statSync(resolvedGuide);
    } catch {
      sendJson(res, 404, { error: `Guide "${locale}/${slug}" unavailable` }, sourceUrl);
      return;
    }
    if (!stat.isFile()) {
      sendJson(res, 403, { error: "Forbidden: guide target is not a file" }, sourceUrl);
      return;
    }

    const markdown = fs.readFileSync(resolvedGuide, "utf8");
    const firstHeading = /^#\s+(.+)$/m.exec(markdown)?.[1]?.trim() ?? slug;
    let backLabel = "Back to Dashboard";
    try {
      const canonicalI18nRoot = fs.realpathSync(i18nDir);
      const dictPath = fs.realpathSync(path.join(canonicalI18nRoot, `${locale}.json`));
      if (dictPath.startsWith(canonicalI18nRoot + path.sep)) {
        const parsedDict = z.record(z.string(), z.unknown()).safeParse(
          JSON.parse(fs.readFileSync(dictPath, "utf8"))
        );
        if (
          parsedDict.success &&
          typeof parsedDict.data["backToDashboard"] === "string" &&
          parsedDict.data["backToDashboard"].length > 0
        ) {
          backLabel = parsedDict.data["backToDashboard"];
        }
      }
    } catch {
      // Fall back to default English label when optional i18n file is absent.
    }
    const html = renderSanitizedGuideHtml(markdown, {
      title: firstHeading,
      locale: locale as DashboardLocale,
      sourceUrl,
      appVersion,
      gitCommit,
      backLabel
    });

    sendTextResponse(res, 200, "text/html; charset=utf-8", html, sourceUrl);
  };

  const handleGetEvents = (_req: IncomingMessage, res: ServerResponse): void => {
    if (disposed) {
      sendJson(res, 503, { error: "Dashboard UI is shutting down" }, sourceUrl);
      return;
    }
    if (sseClients.size >= maxSseClients) {
      sendJson(res, 503, { error: `Maximum SSE clients (${maxSseClients}) reached` }, sourceUrl);
      return;
    }

    setSecurityHeaders(res, sourceUrl, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no"
    });
    res.writeHead(200);

    sseClients.add(res);
    const cleanup = (): void => {
      sseClients.delete(res);
      stopHeartbeatIfIdle();
    };
    res.once("close", cleanup);
    res.once("finish", cleanup);
    res.once("error", cleanup);

    const snapshot = buildSnapshot();
    try {
      res.write(`event: snapshot\ndata: ${JSON.stringify(snapshot)}\n\n`);
    } catch {
      cleanup();
      return;
    }

    ensureHeartbeatRunning();
  };

  return {
    enabled,

    mountRoutes(registerRoute): void {
      if (!enabled) {
        return;
      }
      registerRoute("GET", "/dashboard", handleGetShell);
      registerRoute("GET", "/dashboard/style.css", handleGetCss);
      registerRoute("GET", "/dashboard/app.js", handleGetJs);
      registerRoute("GET", "/dashboard/i18n/:locale", handleGetI18n);
      registerRoute("GET", "/dashboard/guides/:locale/:slug", handleGetGuide);
      registerRoute("GET", "/dashboard/events", handleGetEvents);
    },

    publishTelemetryEvent(event: DashboardTelemetryEvent): void {
      if (!enabled || disposed || sseClients.size === 0) {
        return;
      }
      const eventType = ALLOWED_EVENT_TYPES.has(event.type) ? event.type : "heartbeat";
      const sanitizedPayload = redactTelemetryValue(event.payload);
      const serialized = `event: ${eventType}\ndata: ${JSON.stringify({
        type: eventType,
        payload: sanitizedPayload,
        emittedAtMs: event.emittedAtMs
      })}\n\n`;

      for (const client of [...sseClients]) {
        if (client.destroyed || client.writableEnded) {
          sseClients.delete(client);
          continue;
        }
        try {
          client.write(serialized);
        } catch {
          sseClients.delete(client);
        }
      }
      stopHeartbeatIfIdle();
    },

    async dispose(): Promise<void> {
      disposed = true;
      if (heartbeatTimer !== null) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      for (const client of [...sseClients]) {
        try {
          if (!client.destroyed && !client.writableEnded) {
            client.end();
          }
        } catch {
          // Ignore teardown write errors
        }
      }
      sseClients.clear();
    }
  };
}
