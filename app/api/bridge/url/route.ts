import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { apiError } from "@/lib/api";
import { workerAuthorized } from "@/lib/worker-auth";
import {
  BRIDGE_API_KEY_KEY,
  BRIDGE_BACKUP_URL_KEY,
  BRIDGE_URL_KEY,
  bridgeConfig,
  bridgeEnvKey,
  bridgeEnvUrl,
  bridgeProbe,
  invalidateBridgeUrlCache,
} from "@/lib/bridge";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

const schema = z.object({
  url: z.string().trim().url().max(200),
  backupUrl: z.string().trim().url().max(200).optional(),
  key: z.string().trim().min(8).max(200).optional(),
});

/**
 * Called by scripts/watch-tunnel.ps1 whenever the Cloudflare quick tunnels
 * rotate. It stores the healthy tunnel plus a backup in the database, so the
 * switch is instant (no Vercel redeploy) and a single dead tunnel no longer
 * takes the dashboard offline.
 */
export async function POST(req: Request) {
  if (!workerAuthorized(req)) return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  try {
    const parsed = schema.safeParse(await req.json().catch(() => null));
    if (!parsed.success) return NextResponse.json({ error: "Send {\"url\": \"https://example.trycloudflare.com\", \"backupUrl\": \"https://backup.trycloudflare.com\"} (and optionally the bridge API key)." }, { status: 400 });

    const url = parsed.data.url.replace(/\/+$/, "");
    const backupUrl = (parsed.data.backupUrl || "").replace(/\/+$/, "");
    const key = (parsed.data.key || "").trim();
    const rows: Array<{ key: string; value: string }> = [{ key: BRIDGE_URL_KEY, value: url }];
    if (backupUrl && backupUrl !== url) rows.push({ key: BRIDGE_BACKUP_URL_KEY, value: backupUrl });
    if (key.length >= 8) rows.push({ key: BRIDGE_API_KEY_KEY, value: key });

    for (const row of rows) {
      await prisma.setting.upsert({ where: { key: row.key }, update: { value: row.value }, create: row });
    }
    // A tunnel that is no longer part of the pool must not stay as the backup.
    if (!backupUrl || backupUrl === url) {
      await prisma.setting.deleteMany({ where: { key: BRIDGE_BACKUP_URL_KEY } });
    }
    invalidateBridgeUrlCache();

    // Confirm the app can actually reach the bridge through the new URL.
    const config = await bridgeConfig();
    let reachable = "no";
    try {
      const response = await fetch(`${url}/sessions/status`, {
        headers: { "x-api-key": config.key },
        cache: "no-store",
        signal: AbortSignal.timeout(8000),
      });
      reachable = response.ok ? "yes" : `http-${response.status}`;
    } catch { reachable = "no"; }

    return NextResponse.json({ ok: true, url, backupUrl: backupUrl || null, reachable, updatedKey: key.length >= 8 });
  } catch (error) { return apiError(error); }
}

/** Diagnostic helper: which URL is live, where it came from, does it answer? */
export async function GET() {
  const config = await bridgeConfig();
  const probe = await bridgeProbe();
  const envUrl = bridgeEnvUrl();
  return NextResponse.json({
    url: config.base || null,
    backupUrl: config.backup || null,
    configured: config.configured,
    reachable: probe.reachable,
    servedBy: probe.via || config.base,
    urlSource: config.base && config.base === envUrl ? "env" : "database",
    keySource: config.key && config.key === bridgeEnvKey() ? "env" : "database",
  });
}
