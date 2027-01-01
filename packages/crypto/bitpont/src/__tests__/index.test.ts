import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { usdc } from "../payments.js";

const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
const client = new Client({ name: "test", version: "1" });
const fetchMock = vi.fn();
vi.mock("@modelcontextprotocol/sdk/server/stdio.js", () => ({
  StdioServerTransport: class { constructor() { return serverSide; } },
}));

beforeAll(async () => {
  vi.stubGlobal("fetch", fetchMock);
  vi.stubEnv("BITPONT_BASE_URL", "https://example.test/api/");
  await import("../index.js");
  await client.connect(clientSide);
});
beforeEach(() => { fetchMock.mockReset(); });
afterAll(async () => {
  await client.close();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

async function call(name: string, args: Record<string, unknown>) {
  const result = await client.callTool({ name, arguments: args });
  expect(result.isError).toBeFalsy();
  const [block] = result.content as { text: string }[];
  return JSON.parse(block.text);
}

const fixture = { submitted: false, amount: "10000000", minOut: "9000001", outAmount: "9100000" };
const input = { source: "base", destination: "solana", amount: "10" };
const reply = (data: object, state = "available") => Response.json({ state, data });
const route = { ...fixture, reviewUrl: "/bridge/base/usdc/solana/usdc/" };

it("exposes only read-only tools", async () => {
  const { tools } = await client.listTools();
  expect(tools).toHaveLength(8);
  expect(tools.every(t => t.annotations?.readOnlyHint)).toBe(true);
});

it("scopes the catalog to supported networks and preserves partial results", async () => {
  fetchMock.mockResolvedValueOnce(reply({ chains: [{ id: "evm:8453" }] }, "partial"));
  const catalog = await call("list_payment_networks", {});
  expect(catalog.partial).toBe(true);
  expect(catalog.networks.filter((n: { bridgeListed: boolean }) => n.bridgeListed)).toHaveLength(1);
  fetchMock.mockResolvedValueOnce(reply({ tokens: [
    { chainId: usdc.base.id, symbol: "USDC", decimals: 6, address: usdc.ethereum.address },
  ] }, "partial"));
  expect(await call("check_usdc", { network: "base" })).toMatchObject({ match: false, partial: true });
});

it("preserves SOL precision and sends a decimal swap amount", async () => {
  fetchMock.mockResolvedValueOnce(reply({
    workspace: "/swap/sol/usdc/", quote: { ...fixture, amount: "10000001" },
  }));
  expect(await call("quote_sol_swap", { sell: "SOL", amount: "0.010000001" }))
    .toMatchObject({ minimumOut: "9.000001", buy: "USDC" });
  expect(JSON.parse(fetchMock.mock.calls[0][1].body).amount).toBe("0.010000001");
});

it("sends only the expected bridge fields in base units and preserves the native fee", async () => {
  fetchMock.mockResolvedValueOnce(reply({
    ...route, additionalSourceFee: { amount: "1000000000000000", decimals: 18, symbol: "ETH" },
  }));
  const result = await call("quote_usdc_bridge", input);
  expect(result.additionalSourceFee).toEqual({ amount: "0.001", asset: "ETH" });
  expect(result.review).toBe("https://www.bitpont.com/bridge/base/usdc/solana/usdc/#bridgeTicket");
  const [url, init] = fetchMock.mock.calls[0];
  expect(url).toBe("https://example.test/api/agent/bridge/quote");
  expect(JSON.parse(init.body)).toEqual({
    sourceChain: "evm:8453", destinationChain: "solana:mainnet", from: usdc.base.address,
    to: usdc.solana.address, amount: "10000000", slippageBps: 50,
  });
});

it.each([{ expiresAt: 1 }, { submitted: true }, { minOut: "0" }, { minOut: "9900000" },
  { amount: "1" }, { warning: "unavailable" }, { reviewUrl: "https://example.test/" },
])("rejects a stale or inconsistent quote %j", async override => {
  fetchMock.mockResolvedValueOnce(reply({ ...route, ...override }));
  expect((await client.callTool({ name: "quote_usdc_bridge", arguments: input })).isError).toBe(true);
});

it("retains a valid route when another source fails", async () => {
  fetchMock.mockResolvedValueOnce(reply(route)).mockResolvedValueOnce(new Response("", { status: 503 }));
  const result = await call("compare_usdc_bridges", {
    sources: ["base", "ethereum"], destination: "solana", amount: "10",
  });
  expect(result[0].minimumOut).toBe("9.000001");
  expect(result[1]).toEqual({ source: "ethereum", unavailable: true });
});

it("calculates decimal gaps and leaves the split remainder unallocated without HTTP", async () => {
  expect(await call("budget_usdc_payouts", {
    network: "base", amounts: ["0.1", "0.2"], available: "0.299999",
  })).toMatchObject({ total: "0.3", shortfallBeforeFees: "0.000001" });
  expect(await call("split_usdc_budget", { network: "solana", total: "1", recipients: 3 }))
    .toMatchObject({ perRecipient: "0.333333", remainder: "0.000001" });
  expect(fetchMock).not.toHaveBeenCalled();
});

it("does not echo or upload recipient rows", async () => {
  const address = "0x" + "ab".repeat(20);
  const csv = "address,amount\r\n" + address + ",1.23\r\n";
  const result = await call("check_payout_csv", { network: "base", csv });
  expect(result.total).toBe("1.23");
  expect(JSON.stringify(result)).not.toContain(address);
  const duplicate = await client.callTool({
    name: "check_payout_csv", arguments: { network: "base", csv: csv + "0x" + "AB".repeat(20) + ",4" },
  });
  expect(duplicate.isError).toBe(true);
  expect(JSON.stringify(duplicate)).not.toContain(address);
  expect(fetchMock).not.toHaveBeenCalled();
});

it.each([
  ["quote_sol_swap", { sell: "USDC", amount: "0.0000001" }],
  ["quote_usdc_bridge", { ...input, destination: "base" }],
  ["quote_usdc_bridge", { ...input, wallet: "unexpected" }],
  ["compare_usdc_bridges", { sources: ["base", "base"], destination: "solana", amount: "1" }],
  ["budget_usdc_payouts", { network: "base", amounts: Array(501).fill("1") }],
  ["check_payout_csv", { network: "base", csv: "address,amount\n" + usdc.base.address + ",=4" }],
  ["split_usdc_budget", { network: "base", total: "0.000001", recipients: 2 }],
] as const)("rejects invalid %s input locally", async (name, args) => {
  expect((await client.callTool({ name, arguments: args })).isError).toBe(true);
  expect(fetchMock).not.toHaveBeenCalled();
});

it.each([{ expiresAt: 1 }, { isPartial: true }, { partial: true }, { stale: true }, { expired: true }])(
  "rejects a stale or partial swap wrapper %j", async override => {
    fetchMock.mockResolvedValueOnce(reply({ ...override, workspace: "/swap/sol/usdc/", quote: fixture }));
    const result = await client.callTool({ name: "quote_sol_swap", arguments: { sell: "SOL", amount: "0.01" } });
    expect(result.isError).toBe(true);
  },
);

it("uses the earliest explicit bridge deadline and rejects expired envelopes", async () => {
  const expiresAt = Date.now() + 10000;
  fetchMock.mockResolvedValueOnce(Response.json({ state: "available", expiresAt, data: route }));
  expect((await call("quote_usdc_bridge", input)).validUntil).toBe(new Date(expiresAt).toISOString());
  fetchMock.mockResolvedValueOnce(Response.json({ state: "available", expiresAt: 1, data: route }));
  expect((await client.callTool({ name: "quote_usdc_bridge", arguments: input })).isError).toBe(true);
});
