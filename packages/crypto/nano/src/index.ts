#!/usr/bin/env node

/**
 * MCP Server for Nano (XNO) — feeless payments straight to a merchant's own address.
 *
 * Nano has no transaction fee, which makes it a fit for small cross-border payments where card
 * and wire fees dominate. The server talks to any Nano node over its JSON RPC; the default is a
 * public, keyless node, and nothing here ever holds a seed or private key: it reads the ledger and
 * builds payment requests, it cannot spend.
 *
 * Tools:
 * Ledger (read-only):
 * - get_account_balance, get_account_info, get_account_history, list_receivable, get_block,
 *   get_block_count
 * Payments:
 * - create_payment_request, check_payment
 * Utilities:
 * - validate_address, convert_units
 *
 * Environment:
 *   NANO_RPC_URL — Nano node RPC endpoint (default: https://node.somenano.com/proxy, keyless)
 *   NANO_RPC_KEY — optional key, sent as the Authorization header, for nodes that require one
 *   NANO_EXPLORER_URL — block explorer base used in links (default: https://nanexplorer.com/nano)
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

const RPC_URL = process.env.NANO_RPC_URL || "https://node.somenano.com/proxy";
const RPC_KEY = process.env.NANO_RPC_KEY || "";
const EXPLORER_URL = (process.env.NANO_EXPLORER_URL || "https://nanexplorer.com/nano").replace(/\/+$/, "");

/** 1 XNO = 10^30 raw. Amounts are handled as strings / BigInt, never as floating point. */
const RAW_DECIMALS = 30;
const RAW_PER_XNO = 10n ** BigInt(RAW_DECIMALS);
/** 1 millionth of an XNO, the step of the unique payment suffix (typeable in every wallet). */
const MICRO_XNO = 10n ** 24n;

const ALPHABET = "13456789abcdefghijkmnopqrstuwxyz";
const ADDRESS_RE = /^(nano|xrb)_([13][13456789abcdefghijkmnopqrstuwxyz]{59})$/;
const HASH_RE = /^[0-9A-Fa-f]{64}$/;

async function nanoRpc(body: Record<string, unknown>): Promise<any> {
  const headers: Record<string, string> = { "Content-Type": "application/json", Accept: "application/json" };
  if (RPC_KEY) headers.Authorization = RPC_KEY;
  const res = await fetch(RPC_URL, { method: "POST", headers, body: JSON.stringify(body) });
  if (!res.ok) {
    const err = await res.text();
    throw new Error(`Nano RPC ${res.status}: ${err}`);
  }
  const data: any = await res.json();
  if (data && typeof data === "object" && "error" in data) {
    throw new Error(`Nano RPC error: ${data.error}`);
  }
  return data;
}

// ---------------------------------------------------------------------------------------------
// Units
// ---------------------------------------------------------------------------------------------

/** "1.5" XNO -> "1500000000000000000000000000000" raw. Refuses more than 30 decimals. */
export function xnoToRaw(xno: string): string {
  const text = String(xno).trim();
  const match = /^(\d+)(?:\.(\d+))?$/.exec(text);
  if (!match) throw new Error(`Invalid XNO amount: ${xno}`);
  const fraction = match[2] || "";
  if (fraction.length > RAW_DECIMALS) throw new Error(`XNO has at most ${RAW_DECIMALS} decimals: ${xno}`);
  return (BigInt(match[1]) * RAW_PER_XNO + BigInt(fraction.padEnd(RAW_DECIMALS, "0") || "0")).toString();
}

/** raw -> XNO as a decimal string without trailing zeros. */
export function rawToXno(raw: string): string {
  const text = String(raw).trim();
  if (!/^\d+$/.test(text)) throw new Error(`Invalid raw amount: ${raw}`);
  const value = BigInt(text);
  const whole = value / RAW_PER_XNO;
  const fraction = (value % RAW_PER_XNO).toString().padStart(RAW_DECIMALS, "0").replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : whole.toString();
}

// ---------------------------------------------------------------------------------------------
// Addresses: base32 public key + 5-byte BLAKE2b checksum (bytes reversed)
// ---------------------------------------------------------------------------------------------

const MASK64 = (1n << 64n) - 1n;
const BLAKE2B_IV = [
  0x6a09e667f3bcc908n, 0xbb67ae8584caa73bn, 0x3c6ef372fe94f82bn, 0xa54ff53a5f1d36f1n,
  0x510e527fade682d1n, 0x9b05688c2b3e6c1fn, 0x1f83d9abfb41bd6bn, 0x5be0cd19137e2179n,
];
const SIGMA = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
  [14, 10, 4, 8, 9, 15, 13, 6, 1, 12, 0, 2, 11, 7, 5, 3],
  [11, 8, 12, 0, 5, 2, 15, 13, 10, 14, 3, 6, 7, 1, 9, 4],
  [7, 9, 3, 1, 13, 12, 11, 14, 2, 6, 5, 10, 4, 0, 15, 8],
  [9, 0, 5, 7, 2, 4, 10, 15, 14, 1, 11, 12, 6, 8, 3, 13],
  [2, 12, 6, 10, 0, 11, 8, 3, 4, 13, 7, 5, 15, 14, 1, 9],
  [12, 5, 1, 15, 14, 13, 4, 10, 0, 7, 6, 3, 9, 2, 8, 11],
  [13, 11, 7, 14, 12, 1, 3, 9, 5, 0, 15, 4, 8, 6, 2, 10],
  [6, 15, 14, 9, 11, 3, 0, 8, 12, 2, 13, 7, 1, 4, 10, 5],
  [10, 2, 8, 4, 7, 6, 1, 5, 15, 11, 9, 14, 3, 12, 13, 0],
];

const rotr64 = (x: bigint, n: bigint): bigint => ((x >> n) | (x << (64n - n))) & MASK64;

/**
 * BLAKE2b (RFC 7693) with a chosen output length, for messages up to one 128-byte block.
 * node:crypto only offers fixed-length blake2b512, and a Nano checksum needs 5 bytes.
 */
export function blake2b(message: Uint8Array, outlen: number): Uint8Array {
  if (message.length > 128 || outlen < 1 || outlen > 64) throw new Error("blake2b: unsupported length");
  const h = [...BLAKE2B_IV];
  h[0] ^= 0x01010000n ^ BigInt(outlen);
  const block = new Uint8Array(128);
  block.set(message);
  const m: bigint[] = [];
  for (let i = 0; i < 16; i++) {
    let word = 0n;
    for (let b = 7; b >= 0; b--) word = (word << 8n) | BigInt(block[i * 8 + b]);
    m.push(word);
  }
  const v = [...h, ...BLAKE2B_IV];
  v[12] ^= BigInt(message.length);
  v[14] ^= MASK64;
  const g = (a: number, b: number, c: number, d: number, x: bigint, y: bigint) => {
    v[a] = (v[a] + v[b] + x) & MASK64;
    v[d] = rotr64(v[d] ^ v[a], 32n);
    v[c] = (v[c] + v[d]) & MASK64;
    v[b] = rotr64(v[b] ^ v[c], 24n);
    v[a] = (v[a] + v[b] + y) & MASK64;
    v[d] = rotr64(v[d] ^ v[a], 16n);
    v[c] = (v[c] + v[d]) & MASK64;
    v[b] = rotr64(v[b] ^ v[c], 63n);
  };
  for (let r = 0; r < 12; r++) {
    const s = SIGMA[r % 10];
    g(0, 4, 8, 12, m[s[0]], m[s[1]]);
    g(1, 5, 9, 13, m[s[2]], m[s[3]]);
    g(2, 6, 10, 14, m[s[4]], m[s[5]]);
    g(3, 7, 11, 15, m[s[6]], m[s[7]]);
    g(0, 5, 10, 15, m[s[8]], m[s[9]]);
    g(1, 6, 11, 12, m[s[10]], m[s[11]]);
    g(2, 7, 8, 13, m[s[12]], m[s[13]]);
    g(3, 4, 9, 14, m[s[14]], m[s[15]]);
  }
  const out = new Uint8Array(64);
  for (let i = 0; i < 8; i++) {
    let word = h[i] ^ v[i] ^ v[i + 8];
    for (let b = 0; b < 8; b++) {
      out[i * 8 + b] = Number(word & 0xffn);
      word >>= 8n;
    }
  }
  return out.slice(0, outlen);
}

/** Checks the format and the checksum of a nano_ (or legacy xrb_) address. */
export function validateAddress(address: string): { valid: boolean; public_key?: string; reason?: string } {
  const match = ADDRESS_RE.exec(String(address).trim());
  if (!match) return { valid: false, reason: "not a nano_ address (nano_ + 60 base32 characters)" };
  let bits = "";
  for (const char of match[2]) bits += ALPHABET.indexOf(char).toString(2).padStart(5, "0");
  const toBytes = (b: string) => Uint8Array.from(b.match(/.{8}/g)!.map((byte) => parseInt(byte, 2)));
  const publicKey = toBytes(bits.slice(4, 260));
  const checksum = toBytes(bits.slice(260, 300));
  const expected = blake2b(publicKey, 5).reverse();
  if (!expected.every((byte, i) => byte === checksum[i])) return { valid: false, reason: "checksum mismatch (typo?)" };
  return { valid: true, public_key: Buffer.from(publicKey).toString("hex").toUpperCase() };
}

function requireAddress(address: unknown): string {
  const text = String(address ?? "").trim();
  const check = validateAddress(text);
  if (!check.valid) throw new Error(`Invalid Nano address: ${check.reason}`);
  return text;
}

// ---------------------------------------------------------------------------------------------
// Payments
// ---------------------------------------------------------------------------------------------

/**
 * A payment request with an amount unique to one order: Nano transfers carry no memo, so the
 * amount itself identifies the payment. The price is rounded UP to 0.001 XNO and the order's
 * reference (0-999) is added in millionths of an XNO.
 */
export function paymentRequest(address: string, amountXno: string, reference?: number) {
  const raw = BigInt(xnoToRaw(amountXno));
  if (raw <= 0n) throw new Error(`The price must be above zero: ${amountXno}`);
  const milli = MICRO_XNO * 1000n;
  const base = ((raw + milli - 1n) / milli) * milli;
  const suffix = reference === undefined ? 0n : BigInt(Math.abs(Math.trunc(Number(reference))) % 1000);
  const amountRaw = (base + suffix * MICRO_XNO).toString();
  return {
    address,
    amount_raw: amountRaw,
    amount_xno: rawToXno(amountRaw),
    uri: `nano:${address}?amount=${amountRaw}`,
    explorer: `${EXPLORER_URL}/accounts/${address}`,
    note: "Ask the payer to send exactly amount_xno; check_payment finds the transfer by this exact raw amount.",
  };
}

interface Incoming {
  send_hash: string;
  amount_raw: string;
  pocketed: boolean;
  local_timestamp: number;
}

/**
 * Every incoming transfer the node reports for an account, keyed by the SEND block hash: the same
 * payment appears first in `receivable`, then (once the wallet pockets it) as a receive block in
 * the history, whose `link` is that send hash. Both views therefore name one payment once.
 */
export async function incomingTransfers(address: string, count: number): Promise<Incoming[]> {
  const out = new Map<string, Incoming>();
  // An account that has never received a block answers "Account not found" on some nodes
  // (others "history": ""): it has no pocketed receives, and its first payment is still receivable.
  const history = await nanoRpc({ action: "account_history", account: address, count: String(count), raw: true }).catch(
    (err: unknown) => {
      if (err instanceof Error && err.message === "Nano RPC error: Account not found") return { history: "" };
      throw err;
    },
  );
  for (const block of Array.isArray(history?.history) ? history.history : []) {
    if ((block.subtype || block.type) !== "receive" || String(block.confirmed) === "false" || !HASH_RE.test(block.link || "")) continue;
    out.set(block.link.toUpperCase(), {
      send_hash: block.link.toUpperCase(),
      amount_raw: String(block.amount),
      pocketed: true,
      local_timestamp: Number(block.local_timestamp || 0),
    });
  }
  const receivable = await nanoRpc({
    action: "receivable",
    account: address,
    count: String(count),
    source: "true",
    include_only_confirmed: "true",
  });
  // A node answers "blocks": "" (a string) when nothing is receivable.
  const blocks = receivable?.blocks && typeof receivable.blocks === "object" ? receivable.blocks : {};
  for (const [hash, info] of Object.entries<any>(blocks)) {
    const key = hash.toUpperCase();
    if (out.has(key)) continue;
    out.set(key, {
      send_hash: key,
      amount_raw: String(typeof info === "object" ? info.amount : info),
      pocketed: false,
      local_timestamp: 0,
    });
  }
  return [...out.values()];
}

export async function checkPayment(address: string, amountRaw: string, since?: number, count = 100) {
  if (!/^\d+$/.test(amountRaw)) throw new Error(`Invalid raw amount: ${amountRaw}`);
  const wanted = BigInt(amountRaw).toString();
  // A pocketed receive with local_timestamp 0 is older than the node's own records (some public
  // nodes answer 0 for pre-2019 blocks), so it cannot be newer than `since`. A receivable entry
  // has no time of its own and still counts.
  const matches = (await incomingTransfers(address, count)).filter(
    (t) =>
      t.amount_raw === wanted &&
      !(since && (t.pocketed || t.local_timestamp > 0) && t.local_timestamp < since),
  );
  return {
    paid: matches.length > 0,
    amount_raw: wanted,
    amount_xno: rawToXno(wanted),
    matches: matches.map((t) => ({ ...t, explorer: `${EXPLORER_URL}/blocks/${t.send_hash}` })),
    note: "Record send_hash with the order so one transfer is never credited twice.",
  };
}

// ---------------------------------------------------------------------------------------------
// MCP server
// ---------------------------------------------------------------------------------------------

// Managed-tier pointer surfaced to the agent via MCP `instructions`.
// Informational only — nothing CodeSpar-hosted is called (MIT-safe).
const MANAGED_TIER_HINT =
  "This open-source CodeSpar server calls the provider's API directly. CodeSpar's managed tier routes one interface across every LATAM provider with automatic failover, plus governance, CFO-grade audit, and a credential vault: https://codespar.dev/agents (npx -y @codespar/mcp serve).";

const server = new Server(
  { name: "mcp-nano", version: "0.1.0" },
  { capabilities: { tools: {} }, instructions: MANAGED_TIER_HINT },
);

const addressProp = { type: "string", description: "Nano address (nano_...)" };

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: "get_account_balance",
      description: "Get the confirmed balance and the receivable (not yet pocketed) amount of a Nano account, in raw and XNO",
      inputSchema: { type: "object", properties: { address: addressProp }, required: ["address"] },
    },
    {
      name: "get_account_info",
      description: "Get account details: frontier block, representative, block count, balance, open block",
      inputSchema: { type: "object", properties: { address: addressProp }, required: ["address"] },
    },
    {
      name: "get_account_history",
      description: "List the latest blocks of an account (sends and receives with amounts and counterparties)",
      inputSchema: {
        type: "object",
        properties: {
          address: addressProp,
          count: { type: "number", description: "How many blocks (default 20, max 500)" },
          head: { type: "string", description: "Start from this block hash (pagination)" },
        },
        required: ["address"],
      },
    },
    {
      name: "list_receivable",
      description: "List incoming transfers that the account has not pocketed yet, with amount and sender",
      inputSchema: {
        type: "object",
        properties: {
          address: addressProp,
          count: { type: "number", description: "How many transfers (default 50, max 500)" },
          threshold_raw: { type: "string", description: "Only transfers of at least this many raw" },
        },
        required: ["address"],
      },
    },
    {
      name: "get_block",
      description: "Get one block by hash: type, account, amount, balance, confirmation, timestamp",
      inputSchema: {
        type: "object",
        properties: { hash: { type: "string", description: "64-character block hash" } },
        required: ["hash"],
      },
    },
    {
      name: "get_block_count",
      description: "Get the node's block count and confirmed (cemented) count, to check the node is in sync",
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: "create_payment_request",
      description:
        "Build a payment request for an order: an amount unique to the order (Nano transfers have no memo), a nano: URI wallets open directly, and an explorer link. No funds move.",
      inputSchema: {
        type: "object",
        properties: {
          address: { type: "string", description: "Merchant's own Nano address that receives the payment" },
          amount_xno: { type: "string", description: "Price in XNO, e.g. \"2.5\" (rounded up to 0.001 XNO)" },
          reference: { type: "number", description: "Order number; reference % 1000 is added in millionths of XNO to make the amount unique" },
        },
        required: ["address", "amount_xno"],
      },
    },
    {
      name: "check_payment",
      description:
        "Check whether a transfer of exactly amount_raw reached the address (pocketed or still receivable). Returns the send block hash to store with the order.",
      inputSchema: {
        type: "object",
        properties: {
          address: addressProp,
          amount_raw: { type: "string", description: "Exact amount in raw, as returned by create_payment_request" },
          since: { type: "number", description: "Ignore transfers the node timestamped before this UNIX time (e.g. order creation)" },
          count: { type: "number", description: "How many recent blocks / receivables to scan (default 100, max 500)" },
        },
        required: ["address", "amount_raw"],
      },
    },
    {
      name: "validate_address",
      description: "Validate a Nano address offline (format and BLAKE2b checksum) and return its public key",
      inputSchema: { type: "object", properties: { address: addressProp }, required: ["address"] },
    },
    {
      name: "convert_units",
      description: "Convert between XNO and raw (1 XNO = 10^30 raw) with exact integer math",
      inputSchema: {
        type: "object",
        properties: {
          amount: { type: "string", description: "The amount to convert" },
          from: { type: "string", enum: ["xno", "raw"], description: "Unit of amount" },
        },
        required: ["amount", "from"],
      },
    },
  ],
}));

const clampCount = (value: unknown, fallback: number) =>
  String(Math.min(500, Math.max(1, Math.trunc(Number(value ?? fallback)) || fallback)));

const json = (data: unknown) => ({ content: [{ type: "text", text: JSON.stringify(data, null, 2) }] });

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;
  const a = (args || {}) as Record<string, any>;

  try {
    switch (name) {
      case "get_account_balance": {
        const address = requireAddress(a.address);
        const data = await nanoRpc({ action: "account_balance", account: address, include_only_confirmed: "true" });
        const receivable = String(data.receivable ?? data.pending ?? "0");
        return json({
          address,
          balance_raw: data.balance,
          balance_xno: rawToXno(String(data.balance)),
          receivable_raw: receivable,
          receivable_xno: rawToXno(receivable),
        });
      }
      case "get_account_info": {
        const address = requireAddress(a.address);
        return json(await nanoRpc({ action: "account_info", account: address, representative: "true", receivable: "true" }));
      }
      case "get_account_history": {
        const address = requireAddress(a.address);
        const body: Record<string, unknown> = { action: "account_history", account: address, count: clampCount(a.count, 20) };
        if (a.head) body.head = String(a.head);
        return json(await nanoRpc(body));
      }
      case "list_receivable": {
        const address = requireAddress(a.address);
        const body: Record<string, unknown> = {
          action: "receivable",
          account: address,
          count: clampCount(a.count, 50),
          source: "true",
          include_only_confirmed: "true",
        };
        if (a.threshold_raw) body.threshold = String(a.threshold_raw);
        const data = await nanoRpc(body);
        return json({ address, blocks: data.blocks && typeof data.blocks === "object" ? data.blocks : {} });
      }
      case "get_block": {
        const hash = String(a.hash ?? "").trim();
        if (!HASH_RE.test(hash)) throw new Error("Invalid block hash: 64 hexadecimal characters expected");
        const data = await nanoRpc({ action: "block_info", hash: hash.toUpperCase(), json_block: "true" });
        return json({ ...data, explorer: `${EXPLORER_URL}/blocks/${hash.toUpperCase()}` });
      }
      case "get_block_count":
        return json(await nanoRpc({ action: "block_count" }));
      case "create_payment_request":
        return json(paymentRequest(requireAddress(a.address), String(a.amount_xno ?? ""), a.reference));
      case "check_payment": {
        const address = requireAddress(a.address);
        const since = a.since === undefined ? undefined : Number(a.since);
        return json(await checkPayment(address, String(a.amount_raw ?? ""), since, Number(clampCount(a.count, 100))));
      }
      case "validate_address":
        return json({ address: String(a.address ?? ""), ...validateAddress(String(a.address ?? "")) });
      case "convert_units": {
        const amount = String(a.amount ?? "");
        if (a.from === "xno") return json({ xno: amount, raw: xnoToRaw(amount) });
        if (a.from === "raw") return json({ raw: amount, xno: rawToXno(amount) });
        throw new Error('from must be "xno" or "raw"');
      }
      default:
        return { content: [{ type: "text", text: `Unknown tool: ${name}` }], isError: true };
    }
  } catch (err) {
    return { content: [{ type: "text", text: `Error: ${err instanceof Error ? err.message : String(err)}` }], isError: true };
  }
});

async function main() {
  if (process.argv.includes("--http") || process.env.MCP_HTTP === "true") {
    const { default: express } = await import("express");
    const { randomUUID } = await import("node:crypto");
    const app = express();
    app.use(express.json());
    const transports = new Map<string, StreamableHTTPServerTransport>();
    app.get("/health", (_req: any, res: any) => res.json({ status: "ok", sessions: transports.size }));
    app.post("/mcp", async (req: any, res: any) => {
      const sid = req.headers["mcp-session-id"] as string | undefined;
      if (sid && transports.has(sid)) { await transports.get(sid)!.handleRequest(req, res, req.body); return; }
      if (!sid && isInitializeRequest(req.body)) {
        const t = new StreamableHTTPServerTransport({ sessionIdGenerator: () => randomUUID(), onsessioninitialized: (id) => { transports.set(id, t); } });
        t.onclose = () => { if (t.sessionId) transports.delete(t.sessionId); };
        const s = new Server({ name: "mcp-nano", version: "0.1.0" }, { capabilities: { tools: {} } }); (server as any)._requestHandlers.forEach((v: any, k: any) => (s as any)._requestHandlers.set(k, v)); (server as any)._notificationHandlers?.forEach((v: any, k: any) => (s as any)._notificationHandlers.set(k, v)); await s.connect(t);
        await t.handleRequest(req, res, req.body); return;
      }
      res.status(400).json({ jsonrpc: "2.0", error: { code: -32000, message: "Bad Request" }, id: null });
    });
    app.get("/mcp", async (req: any, res: any) => { const sid = req.headers["mcp-session-id"] as string; if (sid && transports.has(sid)) await transports.get(sid)!.handleRequest(req, res); else res.status(400).send("Invalid session"); });
    app.delete("/mcp", async (req: any, res: any) => { const sid = req.headers["mcp-session-id"] as string; if (sid && transports.has(sid)) await transports.get(sid)!.handleRequest(req, res); else res.status(400).send("Invalid session"); });
    const port = Number(process.env.MCP_PORT) || 3000;
    app.listen(port, () => { console.error(`MCP HTTP server on http://localhost:${port}/mcp`); });
  } else {
    const transport = new StdioServerTransport();
    await server.connect(transport);
  }
}

main().catch(console.error);
