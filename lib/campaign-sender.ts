import { prisma } from "@/lib/prisma";
import { accountAccessToken, phoneForWhatsAppApi, sendCloudMessage, WhatsAppApiError } from "@/lib/whatsapp";
import { BridgeApiError, bridgeMinDelayMs, bridgeSend, renderBridgeMessage, syncBridgeAccountStatuses } from "@/lib/bridge";

type CloudSendResponse = { messages?: { id?: string }[] };
type SenderAccount = {
  id: string;
  name: string;
  provider: string;
  bridgeSessionId: string | null;
  phoneNumberId: string | null;
  accessTokenEncrypted: string | null;
  status: string;
  tokenExpiresAt: Date | null;
};

function templateParameters(body: string, contact: { name: string; phone: string; email: string | null }) {
  const indexes = [...body.matchAll(/\{\{(\d+)\}\}/g)].map(match => Number(match[1]));
  const count = Math.max(0, ...indexes);
  if (count === 0) return undefined;
  if (count > 3) throw new Error("Campaign templates can use up to three contact fields: {{1}} name, {{2}} phone, {{3}} email.");
  const values = [contact.name, contact.phone, contact.email || ""];
  return [{ type: "body", parameters: values.slice(0, count).map(text => ({ type: "text", text })) }];
}

/** Baileys/QR senders use a session instead of a Meta token. */
export function isBridgeAccount(account: Pick<SenderAccount, "provider">) {
  return account.provider === "bridge";
}

function isSendable(account: SenderAccount) {
  if (account.status !== "connected") return false;
  if (isBridgeAccount(account)) return Boolean(account.bridgeSessionId);
  return Boolean(account.phoneNumberId && (account.accessTokenEncrypted || process.env.WA_ACCESS_TOKEN));
}

export type SendBatchOptions = {
  /** Stop starting new sends after this timestamp so a serverless call can answer in time. */
  deadline?: number;
};

/** How many automatic retries a message gets before it is marked failed. */
const MAX_RETRIES = 6;
/** A "sending" row older than this was left behind by a killed function. */
const STALE_SENDING_MS = 3 * 60 * 1000;

function retryCount(errorText: string | null | undefined) {
  const match = /^retry:(\d+)\|/.exec(errorText || "");
  return match ? Number(match[1]) : 0;
}

function retryReason(reason: string) {
  // Strip an earlier retry marker so it does not pile up.
  return reason.replace(/^retry:\d+\|/, "");
}

export async function sendCampaignBatch(campaignId: string, batchSize = 10, options: SendBatchOptions = {}) {
  const campaign = await prisma.campaign.findUnique({
    where: { id: campaignId },
    include: {
      template: true,
      accountAssignments: { include: { account: true }, orderBy: { assignedAt: "asc" } },
    },
  });
  if (!campaign) throw new Error("Campaign not found.");
  if (campaign.status === "paused") throw new Error("Resume this campaign before sending.");
  if (!campaign.template && !campaign.message.trim()) throw new Error("This campaign has no message or template to send.");

  // Senders: use the assigned numbers, and when the operator assigned none,
  // loop over every connected number so campaigns run from the whole pool.
  const templateOwnerId = campaign.template?.accountId || null;

  const loadConnectedPool = async () =>
    (await prisma.whatsAppAccount.findMany({ where: { status: "connected" }, orderBy: { createdAt: "asc" } })) as SenderAccount[];

  const buildAccounts = (assignments: typeof campaign.accountAssignments, connectedPool: SenderAccount[]) => {
    const assignedAccounts = (assignments.map(item => item.account) as SenderAccount[]).filter(isSendable);
    const pool = assignedAccounts.length ? assignedAccounts : connectedPool.filter(isSendable);
    // A Meta template only exists inside its own WABA, so never rotate that
    // template through a different Meta number. QR senders are unaffected.
    const usable = pool.filter(account => isBridgeAccount(account) || !templateOwnerId || account.id === templateOwnerId);
    return [...usable].sort((a, b) => Number(b.id === templateOwnerId) - Number(a.id === templateOwnerId));
  };

  let accounts = buildAccounts(campaign.accountAssignments, await loadConnectedPool());

  if (accounts.length === 0) {
    // The QR dialog is the usual status writer. If it was closed right after the
    // scan, the row still says "disconnected" while the bridge is connected:
    // ask the bridge and re-read before giving up on this campaign.
    const healed = await syncBridgeAccountStatuses().catch(() => false);
    if (healed) {
      const fresh = await prisma.campaign.findUnique({
        where: { id: campaignId },
        include: { accountAssignments: { include: { account: true }, orderBy: { assignedAt: "asc" } } },
      });
      accounts = buildAccounts(fresh?.accountAssignments ?? campaign.accountAssignments, await loadConnectedPool());
    }
  }

  if (accounts.length === 0) {
    const expiredAccount = (campaign.accountAssignments.map(item => item.account) as SenderAccount[]).find(item => item.status === "expired");
    if (expiredAccount) {
      throw new Error(`The WhatsApp access token for "${expiredAccount.name}" has expired. Open WhatsApp Accounts → Update Token and paste a fresh token.`);
    }
    throw new Error("Connect at least one sender and assign it to this campaign (or leave the assignment empty to use every connected number).");
  }

  // A QR/Baileys sender has no Meta approval step: it sends the rendered text.
  const allBridge = accounts.every(isBridgeAccount);
  if (campaign.template && campaign.template.status !== "approved" && !allBridge) {
    throw new Error("Choose a Meta-approved template before sending a campaign.");
  }
  if (!allBridge && !campaign.template) {
    throw new Error("Meta senders need a Meta-approved template. Choose a template, or send through a QR (Baileys) sender.");
  }

  const expired = accounts.find(account => !isBridgeAccount(account) && account.tokenExpiresAt && account.tokenExpiresAt.getTime() <= Date.now());
  if (expired) {
    throw new Error(`The WhatsApp access token for "${expired.name}" has expired. Please update it in Accounts.`);
  }
  accounts.filter(account => !isBridgeAccount(account)).forEach(account => accountAccessToken(account as Parameters<typeof accountAccessToken>[0]));

  await prisma.message.updateMany({
    where: { campaignId, status: "queued", OR: [{ contact: { is: { optedOut: true } } }, { contact: { is: { marketingOptIn: false } } }] },
    data: { status: "skipped", error: "Contact does not have current marketing consent." },
  });

  // A serverless function can be killed right after a row is claimed as
  // "sending" (60s limit, cold stop, deploy). Such a row used to stay "sending"
  // forever, so the campaign reported a remaining count that never drained and
  // the queue looked stuck. Anything still "sending" with no claim event in the
  // last three minutes is put back in the queue.
  const staleCutoff = new Date(Date.now() - STALE_SENDING_MS);
  const stale = await prisma.message.findMany({
    where: { campaignId, status: "sending", events: { none: { status: "sending", timestamp: { gt: staleCutoff } } } },
    select: { id: true },
    take: 50,
  });
  if (stale.length) {
    await prisma.message.updateMany({
      where: { id: { in: stale.map(row => row.id) } },
      data: { status: "queued", error: "retry:0|Requeued after an interrupted send." },
    });
  }

  const queued = await prisma.message.findMany({
    where: { campaignId, status: "queued", contact: { is: { optedOut: false, marketingOptIn: true } } },
    include: { contact: { select: { id: true, name: true, phone: true, email: true } } },
    orderBy: { createdAt: "asc" },
    take: Math.max(1, Math.min(batchSize, 10)),
  });
  if (queued.length === 0) {
    const grouped = await prisma.message.groupBy({ by: ["status"], where: { campaignId }, _count: { _all: true } });
    const counts = Object.fromEntries(grouped.map(row => [row.status, row._count._all]));
    if ((counts.queued || 0) === 0 && (counts.sending || 0) > 0) {
      return { sent: 0, failed: 0, remaining: counts.sending || 0, status: "running", nextInMs: 0, blocked: false };
    }
    if ((counts.queued || 0) === 0) {
      await prisma.campaign.update({ where: { id: campaignId }, data: { status: "completed", sentAt: campaign.sentAt || new Date(), delivered: counts.delivered || 0, read: counts.read || 0, failed: counts.failed || 0 } });
      return { sent: 0, failed: 0, remaining: 0, status: "completed", nextInMs: 0, blocked: false };
    }
    throw new Error("No consented, queued recipients remain in this campaign.");
  }

  const order = await prisma.message.findMany({ where: { campaignId }, orderBy: { createdAt: "asc" }, select: { id: true } });
  const ordinal = new Map(order.map((item, index) => [item.id, index]));
  const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

  // The operator decides the gap between two messages. The anti-ban floor is
  // per number, not per campaign: with 6 connected numbers a 3s gap still gives
  // every number a full 20s of rest. Jitter keeps the pattern from looking
  // machine-perfect. Meta-only senders use the configured delay as-is.
  const usesBridge = accounts.some(isBridgeAccount);
  const bridgeAccounts = accounts.filter(isBridgeAccount).length || 1;
  const perMessageFloorMs = Math.ceil(bridgeMinDelayMs() / bridgeAccounts);
  const configuredIntervalMs = campaign.rotationIntervalSeconds * 1000;
  const intervalMs = usesBridge ? Math.max(configuredIntervalMs, perMessageFloorMs) : configuredIntervalMs;
  const jitterMs = usesBridge ? Math.round(intervalMs * 0.3) : 0;

  let sent = 0;
  let failed = 0;
  let lastAttemptAt = 0;

  // Bridge spacing must survive separate HTTP batches: the dashboard sends one
  // message per request when a campaign interval is set, so the previous send
  // time is read from the database instead of an in-memory variable.
  if (usesBridge) {
    const lastSent = await prisma.message.findFirst({
      where: { campaignId, status: { in: ["sent", "delivered", "read"] }, sentAt: { not: null } },
      orderBy: { sentAt: "desc" },
      select: { sentAt: true },
    });
    if (lastSent?.sentAt) lastAttemptAt = lastSent.sentAt.getTime();
  }
  // Reserve time for the network round trip so a started send still answers
  // inside the serverless limit.
  const reserveMs = usesBridge ? 22_000 : 5_000;

  // Reported back so the caller knows when the next message becomes due.
  let nextInMs = 0;
  // Set when the transport is down: the remaining messages stay queued and the
  // caller stops instead of hammering a dead bridge with the whole batch.
  let blocked = false;

  for (const message of queued) {
    if (options.deadline && Date.now() + reserveMs >= options.deadline) break;

    const elapsedMs = lastAttemptAt > 0 ? Date.now() - lastAttemptAt : Number.MAX_SAFE_INTEGER;
    const dueInMs = lastAttemptAt > 0 && intervalMs > 0
      ? Math.max(0, intervalMs + Math.round(Math.random() * jitterMs) - elapsedMs)
      : 0;
    if (dueInMs > 1_000) {
      // Not due yet. Never sleep through a serverless request: with a 50s
      // interval the old code spent the whole budget waiting, sent exactly one
      // message per call and made a 480-message campaign look frozen. Report the
      // wait and let the worker tick pick the message up when it is due.
      nextInMs = dueInMs;
      break;
    }
    if (dueInMs > 0) await wait(dueInMs);

    const claim = await prisma.message.updateMany({ where: { id: message.id, status: "queued" }, data: { status: "sending", error: null } });
    if (claim.count !== 1) continue;
    // Claim timestamp, so a function killed mid-send can be detected later.
    await prisma.messageEvent.create({ data: { messageId: message.id, status: "sending" } }).catch(() => undefined);
    try {
      const account = accounts[(ordinal.get(message.id) ?? 0) % accounts.length];
      lastAttemptAt = Date.now();

      if (isBridgeAccount(account)) {
        const text = renderBridgeMessage(campaign.template?.body || campaign.message, message.contact);
        const result = await bridgeSend({
          sessionId: account.bridgeSessionId as string,
          number: message.contact.phone,
          message: text,
        });
        await prisma.$transaction([
          prisma.message.update({ where: { id: message.id }, data: { status: "sent", sentAt: new Date(), error: null } }),
          prisma.messageEvent.create({
            data: {
              messageId: message.id,
              status: "sent",
              payload: { provider: "bridge", sessionId: account.bridgeSessionId, to: result.to ?? message.contact.phone },
            },
          }),
        ]);
        sent += 1;
        continue;
      }

      accountAccessToken(account as Parameters<typeof accountAccessToken>[0]);
      const components = templateParameters(campaign.template?.body ?? "", message.contact);
      const result = await sendCloudMessage<CloudSendResponse>(account as Parameters<typeof sendCloudMessage>[0], {
        to: phoneForWhatsAppApi(message.contact.phone),
        type: "template",
        template: {
          name: campaign.template?.name,
          language: { code: campaign.template?.language },
          ...(components ? { components } : {}),
        },
      });
      const providerId = result.messages?.[0]?.id;
      if (!providerId) throw new Error("Meta accepted the request without returning a message ID.");
      await prisma.$transaction([
        prisma.message.update({ where: { id: message.id }, data: { status: "sent", providerId, sentAt: new Date(), error: null } }),
        prisma.messageEvent.create({ data: { messageId: message.id, status: "sent", payload: { providerId } } }),
      ]);
      sent += 1;
    } catch (error) {
      if (error instanceof BridgeApiError && error.status === 401) {
        const reason = "The WhatsApp bridge rejected the API key (401). Update WA_BRIDGE_API_KEY and resume the campaign.";
        await prisma.message.update({ where: { id: message.id }, data: { status: "failed", error: reason } });
        failed += 1;
        throw new Error(reason);
      }

      let reason = error instanceof WhatsAppApiError || error instanceof BridgeApiError
        ? error.message
        : error instanceof Error ? error.message : "Send failed.";
      let eventStatus = "failed";
      // A dead tunnel / offline bridge is temporary: the recipient must not be
      // burned for it. Requeue with a retry counter instead of marking failed.
      const transportDown = error instanceof BridgeApiError
        ? (error.retryable || error.status === 400 || error.status === 502 || error.status === 503 || error.status === 504)
        : error instanceof Error && /fetch failed|network|socket|timeout|ECONN|ETIMEDOUT|EAI_AGAIN/i.test(error.message);

      if (error instanceof BridgeApiError && error.status === 404) {
        reason = `Number is not registered on WhatsApp. ${reason}`.trim();
        eventStatus = "invalid";
      } else if (transportDown) {
        const attempts = retryCount(message.error) + 1;
        const clean = retryReason(reason).slice(0, 400);
        if (attempts <= MAX_RETRIES) {
          await prisma.message.update({
            where: { id: message.id },
            data: { status: "queued", error: `retry:${attempts}|${clean}` },
          });
          blocked = true;
          // Stop this batch: the bridge is unreachable, so the next message
          // would fail the same way. The worker retries after a short pause.
          break;
        }
        reason = `Gave up after ${MAX_RETRIES} retries. ${clean}`;
      }
      await prisma.$transaction([
        prisma.message.update({ where: { id: message.id }, data: { status: "failed", error: reason.slice(0, 500) } }),
        prisma.messageEvent.create({ data: { messageId: message.id, status: eventStatus, payload: { provider: isBridgeAccount(accounts[(ordinal.get(message.id) ?? 0) % accounts.length]) ? "bridge" : "meta", error: reason.slice(0, 500) } } }),
      ]);
      failed += 1;
    }
  }

  const grouped = await prisma.message.groupBy({ by: ["status"], where: { campaignId }, _count: { _all: true } });
  const counts = Object.fromEntries(grouped.map(row => [row.status, row._count._all]));
  const remaining = (counts.queued || 0) + (counts.sending || 0);
  const nextStatus = remaining > 0 ? "running" : "completed";
  await prisma.campaign.update({
    where: { id: campaignId },
    data: {
      status: nextStatus,
      sentAt: campaign.sentAt || new Date(),
      delivered: counts.delivered || 0,
      read: counts.read || 0,
      failed: counts.failed || 0,
    },
  });
  await prisma.auditLog.create({ data: { action: "campaign.batch_sent", entity: "campaign", entityId: campaignId, detail: { sent, failed, remaining, blocked } } });
  return { sent, failed, remaining, status: nextStatus, nextInMs, blocked };
}
