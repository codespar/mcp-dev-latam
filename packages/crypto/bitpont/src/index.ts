#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { amount, budget, checkCsv, count, display, editor, network, positive, units, usdc } from "./payments.js";
import { bridge, read, swap } from "./quotes.js";

const base = process.env.BITPONT_BASE_URL || "https://www.bitpont.com/api/v1";
const server = new McpServer({ name: "bitpont", version: "0.1.0" });
const remote = { readOnlyHint: true, openWorldHint: true };
const local = { readOnlyHint: true, openWorldHint: false };
const json = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] });
const failure = (message: string) => ({ ...json({ error: message }), isError: true });

async function request(fn: () => Promise<unknown>) {
  try {
    return json(await fn());
  } catch {
    return failure("No current Bitpont result for this request. Check the route and amount or retry later.");
  }
}

server.registerTool("list_payment_networks", {
  description: "List supported USDC payout networks and their current bridge catalog coverage.",
  inputSchema: z.strictObject({}), annotations: remote,
}, () => request(async () => {
  const { state, data } = await read(base, "/read/bridge.networks");
  const chains = z.array(z.object({ id: z.string() })).parse(data.chains);
  return {
    partial: state === "partial" || data.isPartial === true,
    networks: network.options.map(n => ({
      ...editor(n), bridgeListed: chains.some(c => c.id === usdc[n].id),
    })),
  };
}));

server.registerTool("check_usdc", {
  description: "Check whether Bitpont lists the exact native USDC contract or mint with six decimals.",
  inputSchema: z.strictObject({ network }), annotations: remote,
}, ({ network: n }) => request(async () => {
  const { id, address } = usdc[n];
  const query = new URLSearchParams({ chainId: id, q: address });
  const { state, data } = await read(base, "/read/bridge.tokens?" + query);
  const tokens = z.array(z.object({
    chainId: z.string(), address: z.string(), decimals: z.number(), symbol: z.string(),
  })).parse(data.tokens);
  const match = tokens.some(t => t.chainId === id && t.symbol === "USDC" && t.decimals === 6 &&
    (n === "solana" ? t.address : t.address.toLowerCase()) === address);
  return { network: n, address, match, partial: state === "partial" || data.isPartial === true };
}));

server.registerTool("quote_sol_swap", {
  description: "Get a wallet-free SOL to USDC or USDC to SOL estimate on Solana. Sell amount in decimal units.",
  inputSchema: z.strictObject({
    sell: z.enum(["SOL", "USDC"]),
    amount: z.string().regex(/^(0|[1-9]\d{0,11})(\.\d{1,9})?$/).refine(v => /[1-9]/.test(v)),
  }), annotations: remote,
}, ({ sell, amount }) => sell === "USDC" && !positive.safeParse(amount).success
  ? failure("USDC supports six decimal places.")
  : request(() => swap(base, sell, amount)));

server.registerTool("quote_usdc_bridge", {
  description: "Estimate native USDC received on another network. Enter the source amount in USDC.",
  inputSchema: z.strictObject({ source: network, destination: network, amount: positive }),
  annotations: remote,
}, ({ source, destination, amount }) => source === destination
  ? failure("Choose two different networks.")
  : request(() => bridge(base, source, destination, amount)));

server.registerTool("compare_usdc_bridges", {
  description: "Compare the same USDC amount from two or three distinct sources. Check source fees separately.",
  inputSchema: z.strictObject({
    sources: z.array(network).min(2).max(3), destination: network, amount: positive,
  }), annotations: remote,
}, async ({ sources, destination, amount }) => {
  if (new Set([...sources, destination]).size !== sources.length + 1) {
    return failure("Choose distinct source and destination networks.");
  }
  const results = await Promise.allSettled(sources.map(n => bridge(base, n, destination, amount)));
  const routes = results.map((r, i) => r.status === "fulfilled" && Date.parse(r.value.validUntil) > Date.now()
    ? r.value : { source: sources[i], unavailable: true });
  return routes.every(r => "unavailable" in r) ? failure("No current bridge quotes.") : json(routes);
});

server.registerTool("budget_usdc_payouts", {
  description: "Total up to 500 USDC payments locally and optionally calculate a shortfall before fees.",
  inputSchema: z.strictObject({
    network, amounts: z.array(positive).min(1).max(500), available: amount.optional(),
  }), annotations: local,
}, args => json(budget(args.network, args.amounts, args.available)));

server.registerTool("split_usdc_budget", {
  description: "Divide USDC equally among 1 to 500 recipients locally. Leave any indivisible remainder unallocated.",
  inputSchema: z.strictObject({ network, total: positive, recipients: count }), annotations: local,
}, ({ network, total, recipients }) => {
  const raw = units(total), n = BigInt(recipients);
  if (raw < n) return failure("Budget is less than one USDC base unit per recipient.");
  return json({ ...editor(network), recipients, perRecipient: display(raw / n), remainder: display(raw % n) });
});

server.registerTool("check_payout_csv", {
  description: "Check local USDC CSV format, duplicate addresses and total. Only use public addresses approved for this MCP client. No ownership or checksum verification.",
  inputSchema: z.strictObject({ network, csv: z.string().min(1).max(35000) }), annotations: local,
}, ({ network, csv }) => {
  try {
    return json(checkCsv(network, csv));
  } catch (error) {
    return failure(error instanceof Error ? error.message : "Invalid payment CSV.");
  }
});

await server.connect(new StdioServerTransport());
