import { z } from "zod";
import { display, units, usdc, type Network } from "./payments.js";

const raw = z.string().regex(/^\d{1,32}$/);
const freshness = z.object({
  expiresAt: z.number().int().positive().nullish(),
  isPartial: z.literal(false).optional(),
  partial: z.literal(false).optional(),
  stale: z.literal(false).optional(),
  expired: z.literal(false).optional(),
});
const estimate = freshness.extend({
  submitted: z.literal(false),
  amount: raw, outAmount: raw, minOut: raw,
  additionalSourceFee: z.object({
    amount: raw, decimals: z.number().int().min(0).max(18),
    symbol: z.string().regex(/^[A-Za-z0-9]{1,12}$/),
  }).nullish(),
});

export async function read(base: string, path: string, body?: object) {
  const res = await fetch(base.replace(/\/$/, "") + path, {
    ...(body && {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
    signal: AbortSignal.timeout(10000), redirect: "error", cache: "no-store",
  });
  if (!res.ok) throw new Error("Bitpont request failed");
  return z.looseObject({
    state: z.enum(["available", "partial"]),
    data: z.record(z.string(), z.unknown()),
  }).parse(await res.json());
}

async function quote(base: string, path: string, body: object, route: string,
  input: bigint, decimals: number) {
  const bridge = path === "/agent/bridge/quote";
  const envelope = await read(base, path, body);
  const { state, data } = envelope;
  const review = bridge ? data.reviewUrl : data.workspace;
  if (state !== "available" || data.warning || review !== route) throw new Error("Route unavailable");
  const q = estimate.parse(bridge ? data : data.quote);
  const now = Date.now();
  const validUntil = Math.min(now + 20_000, q.expiresAt ?? Infinity,
    freshness.parse(envelope).expiresAt ?? Infinity, freshness.parse(data).expiresAt ?? Infinity);
  if (BigInt(q.amount) !== input || BigInt(q.minOut) <= 0n ||
      BigInt(q.minOut) > BigInt(q.outAmount) || validUntil <= now) {
    throw new Error("Invalid or expired quote");
  }
  const fee = q.additionalSourceFee;
  return {
    estimatedOut: display(BigInt(q.outAmount), decimals),
    minimumOut: display(BigInt(q.minOut), decimals),
    additionalSourceFee: fee ? { amount: display(BigInt(fee.amount), fee.decimals), asset: fee.symbol } : null,
    validUntil: new Date(validUntil).toISOString(),
    review: "https://www.bitpont.com" + route + (bridge ? "#bridgeTicket" : "#swap-workspace"),
    note: "Indicative only at 50 bps slippage. Refresh the quote and check fees before signing.",
  };
}

export async function swap(base: string, sell: "SOL" | "USDC", amount: string) {
  const tokens = { SOL: "So11111111111111111111111111111111111111112", USDC: usdc.solana.address };
  const buy = sell === "SOL" ? "USDC" : "SOL";
  const result = await quote(base, "/agent/swap/network-quote", {
    network: "solana", from: tokens[sell], to: tokens[buy], amount, slippageBps: 50,
  }, "/swap/" + sell.toLowerCase() + "/" + buy.toLowerCase() + "/",
  units(amount, sell === "SOL" ? 9 : 6), buy === "SOL" ? 9 : 6);
  return { sell, buy, amount, ...result };
}

export async function bridge(base: string, source: Network, destination: Network, amount: string) {
  if (source === destination) throw new Error("Choose distinct networks");
  const input = units(amount);
  const result = await quote(base, "/agent/bridge/quote", {
    sourceChain: usdc[source].id, destinationChain: usdc[destination].id,
    from: usdc[source].address, to: usdc[destination].address,
    amount: input.toString(), slippageBps: 50,
  }, "/bridge/" + source + "/usdc/" + destination + "/usdc/", input, 6);
  return { source, destination, amount, token: "USDC", ...result };
}
