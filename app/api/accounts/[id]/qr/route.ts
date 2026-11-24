import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { bridgeAccountStatus, bridgePhone, bridgeQr, bridgeRestartSession, bridgeStartSession, BridgeApiError } from "@/lib/bridge";

export const dynamic = "force-dynamic";
export const maxDuration = 20;

/**
 * Returns the live QR code for a bridge (Baileys) sender.
 *
 * The bridge API key never reaches the browser: this route calls the bridge
 * server-side and only forwards the data URL plus the current status.
 */
export async function GET(_: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const account = await prisma.whatsAppAccount.findUnique({ where: { id } });
    if (!account) return NextResponse.json({ error: "Account not found." }, { status: 404 });
    if (account.provider !== "bridge" || !account.bridgeSessionId) {
      return NextResponse.json({ error: "This sender is not a QR (Baileys) sender." }, { status: 400 });
    }

    let state = await bridgeQr(account.bridgeSessionId);
    // Only a session that was never started needs a socket. "disconnected" is a
    // normal 3-5 second gap between two QR rotations and the bridge reconnects on
    // its own; starting it on every poll recycled the socket every 3 seconds, so
    // the QR changed faster than the phone could ever scan it.
    if (state.status === "not_started") {
      await bridgeStartSession(account.bridgeSessionId);
      // The first Baileys handshake can take a few seconds. Poll instead of
      // waiting a fixed 2.5s: returning an empty QR makes the dialog look dead,
      // and the next poll restarts the socket again, so the session never gets
      // the chance to stabilise.
      const deadline = Date.now() + 8_000;
      while (Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 1_000));
        state = await bridgeQr(account.bridgeSessionId);
        if (state.status === "connected" || (state.status === "qr_ready" && state.qr)) break;
      }
    }

    const status = bridgeAccountStatus(state.status);
    const phone = bridgePhone(state.phone ?? null);
    if (status === "connected" || phone) {
      const phoneTaken = phone && phone !== account.phone
        ? await prisma.whatsAppAccount.findFirst({ where: { phone, NOT: { id } }, select: { id: true } })
        : null;
      if (status !== account.status || (phone && !phoneTaken && phone !== account.phone)) {
        await prisma.whatsAppAccount.update({
          where: { id },
          data: {
            status,
            ...(phone && !phoneTaken ? { phone } : {}),
            ...(status === "connected" ? { connectedAt: account.connectedAt || new Date() } : {}),
          },
        });
      }
    }

    return NextResponse.json({
      sessionId: account.bridgeSessionId,
      bridgeStatus: state.status,
      status,
      phone,
      qr: state.qr ?? null,
    });
  } catch (error) {
    if (error instanceof BridgeApiError) {
      return NextResponse.json({ error: error.message, code: error.status }, { status: error.status === 503 ? 503 : 502 });
    }
    return NextResponse.json({ error: error instanceof Error ? error.message : "Could not load the QR code." }, { status: 500 });
  }
}

/**
 * Forces a brand new QR for a sender that is not linked yet.
 *
 * A WhatsApp linking code expires in about 20 seconds; if the bridge socket
 * stalled it keeps returning the last image and the phone rejects the scan.
 * Recycling the session is the only reliable fix, so "New QR" calls this
 * instead of just re-polling the same dead code.
 */
export async function POST(_: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const account = await prisma.whatsAppAccount.findUnique({ where: { id } });
    if (!account) return NextResponse.json({ error: "Account not found." }, { status: 404 });
    if (account.provider !== "bridge" || !account.bridgeSessionId) {
      return NextResponse.json({ error: "This sender is not a QR (Baileys) sender." }, { status: 400 });
    }
    if (account.status === "connected") {
      return NextResponse.json({ error: "This number is already linked. Disconnect it first if you want to scan a new one." }, { status: 409 });
    }

    await bridgeRestartSession(account.bridgeSessionId);
    // The new socket needs a moment before Baileys emits its first QR.
    await new Promise(resolve => setTimeout(resolve, 2500));
    const state = await bridgeQr(account.bridgeSessionId);

    return NextResponse.json({
      sessionId: account.bridgeSessionId,
      bridgeStatus: state.status,
      status: bridgeAccountStatus(state.status),
      phone: bridgePhone(state.phone ?? null),
      qr: state.qr ?? null,
    });
  } catch (error) {
    if (error instanceof BridgeApiError) {
      return NextResponse.json({ error: error.message, code: error.status }, { status: error.status === 503 ? 503 : 502 });
    }
    return NextResponse.json({ error: error instanceof Error ? error.message : "Could not refresh the QR code." }, { status: 500 });
  }
}
