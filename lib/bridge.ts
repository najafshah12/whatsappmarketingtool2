/**
 * Client for the self-hosted WhatsApp bridge (the Baileys REST API in the
 * `whatsapp-crm-api` project).
 *
 * The bridge is a small Express server that keeps a WhatsApp Web session per
 * `sessionId` (account1, account2, ...). This module is the only place that
 * talks to it, so every route and the campaign sender share the same timeout,
 * error mapping and message rendering rules.
 */

import { prisma } from "@/lib/prisma";

export type BridgeSessionStatus = {
  sessionId: string;
  status: string;
  phone?: string | null;
};

export type BridgeSendResult = {
  status?: boolean;
  message?: string;
  sentFrom?: string;
  to?: string;
};

/** Error raised for any bridge failure, with the HTTP status the bridge returned. */
export class BridgeApiError extends Error {
  constructor(message: string, readonly status = 502, readonly retryable = false) {
    super(message);
    this.name = "BridgeApiError";
  }
}

/**
 * Bridge location.
 *
 * A free Cloudflare quick tunnel changes its URL every time it is restarted or
 * revoked, and Vercel only applies environment changes on a new deployment. So
 * the live URL *and* the API key are also stored in the database: the tunnel
 * watchdog posts them to /api/bridge/url and the next request uses them — no
 * redeploy, no window where the dashboard points at a dead tunnel. The env vars
 * stay as the fallback for a fresh database or a manual override.
 */
const BRIDGE_URL_KEY = "bridge.url";
const BRIDGE_API_KEY_KEY = "bridge.key";
const BRIDGE_BACKUP_URL_KEY = "bridge.url.backup";
const SETTINGS_CACHE_MS = 10_000;
let cached: { base: string; key: string; backup: string; at: number } | null = null;
// The URL that last answered. A quick tunnel can start returning 530 while the
// other one is fine, so requests retry the backup and remember what worked.
let preferredBase: { base: string; at: number } | null = null;

function cleanUrl(value: string) {
  return (value || "").trim().replace(/\/+$/, "");
}

export function bridgeEnvUrl() {
  return cleanUrl(process.env.WA_BRIDGE_URL || "");
}

export function bridgeEnvKey() {
  return (process.env.WA_BRIDGE_API_KEY || "").trim();
}

export function invalidateBridgeUrlCache() {
  cached = null;
  preferredBase = null;
}

/** Stored settings first, environment second. Never throws. */
export async function bridgeConfig() {
  if (cached && Date.now() - cached.at < SETTINGS_CACHE_MS) {
    return { base: cached.base, key: cached.key, backup: cached.backup, configured: cached.base.length > 0 && cached.key.length > 0 };
  }
  let base = bridgeEnvUrl();
  let key = bridgeEnvKey();
  let backup = "";
  try {
    const rows = await prisma.setting.findMany({
      where: { key: { in: [BRIDGE_URL_KEY, BRIDGE_BACKUP_URL_KEY, BRIDGE_API_KEY_KEY] } },
      select: { key: true, value: true },
    });
    const storedUrl = cleanUrl(rows.find(row => row.key === BRIDGE_URL_KEY)?.value || "");
    const storedBackup = cleanUrl(rows.find(row => row.key === BRIDGE_BACKUP_URL_KEY)?.value || "");
    const storedKey = (rows.find(row => row.key === BRIDGE_API_KEY_KEY)?.value || "").trim();
    if (/^https?:\/\/[^\s]+$/i.test(storedUrl)) base = storedUrl;
    if (/^https?:\/\/[^\s]+$/i.test(storedBackup)) backup = storedBackup;
    if (storedKey.length >= 8) key = storedKey;
  } catch {
    // Database hiccup: the environment fallback keeps the bridge reachable.
  }
  cached = { base, key, backup, at: Date.now() };
  return { base, key, backup, configured: base.length > 0 && key.length > 0 };
}

export async function bridgeBaseUrl() {
  return (await bridgeConfig()).base;
}

export { BRIDGE_URL_KEY, BRIDGE_BACKUP_URL_KEY, BRIDGE_API_KEY_KEY };


/**
 * Minimum gap between two bridge sends. WhatsApp bans numbers that receive
 * machine-speed bursts, so the campaign loop never goes faster than this even
 * when the campaign itself asks for a shorter interval.
 */
export function bridgeMinDelayMs() {
  const raw = Number(process.env.WA_BRIDGE_MIN_DELAY_MS ?? 20000);
  if (!Number.isFinite(raw) || raw < 5000) return 20000;
  return Math.min(raw, 120000);
}

async function bridgeRequestOnce<T>(base: string, key: string, path: string, init: RequestInit, timeoutMs: number): Promise<T> {
  const url = new URL(`${base}${path.startsWith("/") ? path : `/${path}`}`);
  url.searchParams.set("apiKey", key);
  const headers = new Headers(init.headers);
  headers.set("x-api-key", key);
  if (init.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");

  let response: Response;
  try {
    response = await fetch(url, { ...init, headers, cache: "no-store", signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
    throw new BridgeApiError(
      timedOut ? "The WhatsApp bridge did not answer in time." : "Could not reach the WhatsApp bridge server. Check that the tunnel is running.",
      502,
      // A connection-level failure never reached the bridge, so the backup
      // tunnel can safely serve the same request. Timeouts might be a slow
      // send, so those are not retried.
      !timedOut
    );
  }

  const raw = await response.text();
  let data: (T & { status?: boolean; message?: string }) | null = null;
  try {
    data = raw ? JSON.parse(raw) as T & { status?: boolean; message?: string } : null;
  } catch {
    // A dead Cloudflare quick tunnel answers with an HTML error page (HTTP 530).
    throw new BridgeApiError("The WhatsApp bridge returned an unreadable response.", 502, !response.ok);
  }
  if (!data) throw new BridgeApiError("The WhatsApp bridge returned an empty response.", 502, !response.ok);
  if (!response.ok || data.status === false) {
    throw new BridgeApiError(data.message || `WhatsApp bridge request failed (${response.status}).`, response.status || 502);
  }
  return data;
}

async function bridgeRequest<T>(path: string, init: RequestInit = {}, timeoutMs = 25000): Promise<T> {
  const { base, key, backup, configured } = await bridgeConfig();
  if (!configured) {
    throw new BridgeApiError("The QR bridge is offline. Double-click \"Start WhatsApp CRM.bat\" on the PC that runs it, then tap New QR.", 503);
  }

  // Another tunnel answered recently: start there, then fall back to the
  // primary and finally to the stored backup. One dead quick tunnel is thus
  // invisible to the dashboard instead of an "offline" screen.
  const targets: string[] = [];
  const add = (value: string) => { if (value && !targets.includes(value)) targets.push(value); };
  if (preferredBase && Date.now() - preferredBase.at < 120_000 && (preferredBase.base === base || preferredBase.base === backup)) {
    add(preferredBase.base);
  }
  add(base);
  add(backup);

  let lastError: BridgeApiError | null = null;
  for (let index = 0; index < targets.length; index += 1) {
    const target = targets[index];
    try {
      const data = await bridgeRequestOnce<T>(target, key, path, init, timeoutMs);
      preferredBase = target === base ? null : { base: target, at: Date.now() };
      return data;
    } catch (error) {
      const bridgeError = error instanceof BridgeApiError
        ? error
        : new BridgeApiError("Could not reach the WhatsApp bridge server.", 502, true);
      lastError = bridgeError;
      if (!bridgeError.retryable || index === targets.length - 1) throw bridgeError;
    }
  }
  throw lastError ?? new BridgeApiError("Could not reach the WhatsApp bridge server.", 502);
}

export async function bridgeSessions(timeoutMs = 15000) {
  const data = await bridgeRequest<{ status: boolean; totalConnected: number; accounts: BridgeSessionStatus[] }>("/sessions/status", {}, timeoutMs);
  return {
    totalConnected: data.totalConnected ?? 0,
    accounts: Array.isArray(data.accounts) ? data.accounts : [],
  };
}

export async function bridgeSession(sessionId: string) {
  const { accounts } = await bridgeSessions();
  return accounts.find(account => account.sessionId === sessionId) ?? null;
}

export function bridgeSend(input: { sessionId: string; number: string; message: string }) {
  return bridgeRequest<BridgeSendResult>("/send-message", { method: "POST", body: JSON.stringify(input) }, 20000);
}

export function bridgeQr(sessionId: string) {
  return bridgeRequest<{ status: string; qr: string | null; phone?: string | null; qrAgeMs?: number | null }>(
    `/session/qr/${encodeURIComponent(sessionId)}`,
    {},
    15000
  );
}

/**
 * Asks the bridge for a brand new QR by recycling the session socket.
 *
 * The code WhatsApp shows expires in about 20 seconds. When the socket stalls
 * the bridge keeps serving the last image, so the phone reports a dead code —
 * exactly the "QR not working" case. Recycling fixes it in one call.
 */
export async function bridgeRestartSession(sessionId: string) {
  await bridgeRequest<{ status: boolean; message?: string }>(
    `/session/restart/${encodeURIComponent(sessionId)}`,
    { method: "POST" },
    25000
  );
}

/**
 * Asks the bridge to open a session so it starts emitting QR codes.
 * The bridge answers with an HTML page, so the body is intentionally ignored.
 */
export async function bridgeStartSession(sessionId: string) {
  const { base, key, backup, configured } = await bridgeConfig();
  if (!configured) throw new BridgeApiError("The QR bridge is offline. Double-click \"Start WhatsApp CRM.bat\" on the PC that runs it, then tap New QR.", 503);
  const targets = [base, ...(backup && backup !== base ? [backup] : [])];
  for (const target of targets) {
    const url = new URL(`${target}/session/add/${encodeURIComponent(sessionId)}`);
    url.searchParams.set("apiKey", key);
    try {
      const response = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(15000) });
      if (response.ok || response.status < 500) return;
    } catch {
      // Try the other tunnel; the next QR poll reports the real state anyway.
    }
  }
}

/**
 * True when either tunnel answers. Used by the health/diagnostics endpoint so a
 * single dead quick tunnel does not report the whole bridge as offline.
 */
export async function bridgeProbe() {
  const { base, backup, key, configured } = await bridgeConfig();
  if (!configured) return { reachable: "no", url: base, via: null as string | null };
  const targets = [base, ...(backup && backup !== base ? [backup] : [])];
  let last = "no";
  for (const target of targets) {
    try {
      const response = await fetch(`${target}/sessions/status`, {
        headers: { "x-api-key": key },
        cache: "no-store",
        signal: AbortSignal.timeout(6000),
      });
      if (response.ok) return { reachable: "yes", url: base, via: target === base ? null : target };
      last = `http-${response.status}`;
    } catch {
      last = "no";
    }
  }
  return { reachable: last, url: base, via: null as string | null };
}

/** Maps a bridge session status onto the statuses the dashboard already knows. */
export function bridgeAccountStatus(status: string): "connected" | "attention" | "disconnected" {
  if (status === "connected") return "connected";
  if (status === "qr_ready" || status === "connecting") return "attention";
  return "disconnected";
}

/**
 * Copies the bridge's live session state into the database.
 *
 * The QR dialog is the normal writer, but the operator often closes it right
 * after scanning. The sender row then keeps saying "disconnected" while the
 * bridge is happily connected, and the campaign worker refuses to send with
 * "Connect at least one sender" forever. Asking the bridge directly heals it.
 *
 * A session the bridge does not report at all is left untouched (a bridge
 * restart means "unknown", not "logged out").
 */
export async function syncBridgeAccountStatuses() {
  const sessions = await bridgeSessions(8000);
  const byId = new Map(sessions.accounts.map(item => [item.sessionId, item]));
  if (byId.size === 0) return false;

  const rows = await prisma.whatsAppAccount.findMany({
    where: { provider: "bridge", bridgeSessionId: { not: null } },
    select: { id: true, bridgeSessionId: true, status: true, phone: true, connectedAt: true },
  });

  let healed = false;
  for (const row of rows) {
    const session = byId.get(row.bridgeSessionId as string);
    if (!session) continue;
    const status = bridgeAccountStatus(session.status);
    const phone = bridgePhone(session.phone ?? null);
    if (status === row.status && (!phone || phone === row.phone)) continue;
    await prisma.whatsAppAccount.update({
      where: { id: row.id },
      data: {
        status,
        ...(phone ? { phone } : {}),
        ...(status === "connected" ? { connectedAt: row.connectedAt || new Date() } : {}),
      },
    });
    if (status === "connected") healed = true;
  }
  return healed;
}

/**
 * Renders a template body / campaign message as plain text for the bridge.
 * Meta uses {{1}} name, {{2}} phone, {{3}} email; the named variants are
 * accepted too so hand-written campaigns keep working.
 */
export function renderBridgeMessage(body: string, contact: { name: string; phone: string; email?: string | null }) {
  const indexed = [contact.name, contact.phone, contact.email || ""];
  return body
    .replace(/\{\{\s*([1-9])\s*\}\}/g, (_match, index: string) => indexed[Number(index) - 1] ?? "")
    .replace(/\{\{\s*name\s*\}\}/gi, contact.name)
    .replace(/\{\{\s*phone\s*\}\}/gi, contact.phone)
    .replace(/\{\{\s*email\s*\}\}/gi, contact.email || "");
}

/** Strips formatting from the bridge's raw phone (923001234567). */
export function bridgePhone(raw?: string | null) {
  const digits = String(raw ?? "").replace(/\D/g, "").replace(/^00/, "");
  return digits.length >= 8 ? `+${digits}` : null;
}
