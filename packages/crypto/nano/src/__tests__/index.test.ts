import { describe, it, expect, vi, beforeEach } from "vitest";
import { createHash } from "node:crypto";

let listToolsHandler: Function;
let callToolHandler: Function;
let mod: any;

vi.mock("@modelcontextprotocol/sdk/server/index.js", () => {
  class FakeServer {
    constructor() {}
    setRequestHandler(schema: any, handler: Function) {
      if (JSON.stringify(schema).includes("tools/list")) listToolsHandler = handler;
      if (JSON.stringify(schema).includes("tools/call")) callToolHandler = handler;
    }
    connect() { return Promise.resolve(); }
  }
  return { Server: FakeServer };
});

vi.mock("@modelcontextprotocol/sdk/server/stdio.js", () => ({ StdioServerTransport: class {} }));

const GENESIS = "nano_3t6k35gi95xu6tergt6p69ck76ogmitsa8mnijtpxm9fkcm736xtoncuohr3";
const SEND_A = "06B95C8A7EC4116E5BD907CD6DC65D310E065992A2E1D02F337D1A8308DEBC14";
const SEND_B = "1253D068B7E94F311B76444B5E3B94F6D163BFDE64EC143A554C279A389E6E50";

const mockFetch = vi.fn();
global.fetch = mockFetch as any;

const answer = (body: unknown) => ({ ok: true, json: () => Promise.resolve(body), text: () => Promise.resolve(JSON.stringify(body)) });

/** Routes the node's actions to canned answers, the way a real node would reply. */
function node(replies: Record<string, unknown>) {
  mockFetch.mockImplementation(async (_url: string, init: any) => {
    const action = JSON.parse(init.body).action;
    if (!(action in replies)) throw new Error(`unexpected action ${action}`);
    return answer(replies[action]);
  });
}

const call = async (name: string, args: Record<string, unknown> = {}) => {
  const result = await callToolHandler({ params: { name, arguments: args } });
  const text = result.content[0].text;
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { isError: result.isError === true, text, json };
};

const receive = (link: string, amount: string, time = 0, confirmed = "true") => ({
  type: "state", subtype: "receive", link, amount, local_timestamp: String(time), confirmed, hash: "C".repeat(64),
});

beforeEach(async () => {
  vi.resetModules();
  listToolsHandler = undefined as any;
  callToolHandler = undefined as any;
  mockFetch.mockReset();
  global.fetch = mockFetch as any;
  mod = await import("../index.js");
});

describe("mcp-nano", () => {
  it("registers 10 tools", async () => {
    const result = await listToolsHandler();
    expect(result.tools).toHaveLength(10);
  });

  it("blake2b matches the RFC 7693 vector and node's blake2b512", () => {
    expect(Buffer.from(mod.blake2b(Buffer.from("abc"), 64)).toString("hex")).toBe(
      "ba80a53f981c4d0d6a2797b69f12f6e94c212f14685ac4b74b12bb6fdbffa2d17d87c5392aab792dc252d5de4533cc9518d38aa8dbf1925ab92386edd4009923",
    );
    for (const length of [0, 1, 32, 127, 128]) {
      const message = Buffer.alloc(length, 0x5a);
      expect(Buffer.from(mod.blake2b(message, 64)).toString("hex")).toBe(createHash("blake2b512").update(message).digest("hex"));
    }
  });

  it("validates addresses with their checksum", () => {
    expect(mod.validateAddress(GENESIS).valid).toBe(true);
    expect(mod.validateAddress(GENESIS).public_key).toBe("E89208DD038FBB269987689621D52292AE9C35941A7484756ECCED92A65093BA");
    expect(mod.validateAddress("nano_1111111111111111111111111111111111111111111111111111hifc8npp").valid).toBe(true);
    expect(mod.validateAddress(GENESIS.replace(/3$/, "4")).valid).toBe(false);
    expect(mod.validateAddress("bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq").valid).toBe(false);
  });

  it("converts units exactly", async () => {
    expect(mod.xnoToRaw("1")).toBe("1" + "0".repeat(30));
    expect(mod.xnoToRaw("0.000001")).toBe("1" + "0".repeat(24));
    expect(mod.rawToXno("2500234000000000000000000000000")).toBe("2.500234");
    expect(mod.rawToXno("1")).toBe("0." + "0".repeat(29) + "1");
    expect(() => mod.xnoToRaw("1." + "1".repeat(31))).toThrow();
    expect((await call("convert_units", { amount: "1.5", from: "xno" })).json.raw).toBe("15" + "0".repeat(29));
  });

  it("builds a payment request with a unique amount and a nano: URI", async () => {
    const r = await call("create_payment_request", { address: GENESIS, amount_xno: "2.5", reference: 1234 });
    expect(r.json.amount_xno).toBe("2.500234");
    expect(r.json.amount_raw).toBe("2500234" + "0".repeat(24));
    expect(r.json.uri).toBe(`nano:${GENESIS}?amount=2500234${"0".repeat(24)}`);
    expect(r.json.explorer).toBe(`https://nanexplorer.com/nano/accounts/${GENESIS}`);
    // rounded up to 0.001 XNO, never down to zero
    expect(mod.paymentRequest(GENESIS, "0.0001").amount_xno).toBe("0.001");
    expect(mod.paymentRequest(GENESIS, "1.0001", 7).amount_xno).toBe("1.001007");
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("refuses a zero price and rounds a 31-digit raw price up exactly", () => {
    expect(() => mod.paymentRequest(GENESIS, "0")).toThrow();
    expect(() => mod.paymentRequest(GENESIS, "0.000")).toThrow();
    // 1234567890123456789012345678901 raw (above 2^53) rounds up to 1.235 XNO
    const r = mod.paymentRequest(GENESIS, mod.rawToXno("1234567890123456789012345678901"), 42);
    expect(r.amount_raw).toBe("1235042" + "0".repeat(24));
  });

  it("refuses a bad address before calling the node", async () => {
    const r = await call("get_account_balance", { address: GENESIS.replace(/3$/, "4") });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("checksum");
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("finds a payment while receivable and after it is pocketed, under one send hash", async () => {
    const raw = "2500234" + "0".repeat(24);
    node({ account_history: { history: [] }, receivable: { blocks: { [SEND_A]: { amount: raw, source: GENESIS } } } });
    const before = await call("check_payment", { address: GENESIS, amount_raw: raw });
    expect(before.json.paid).toBe(true);
    expect(before.json.matches[0]).toMatchObject({ send_hash: SEND_A, pocketed: false });

    node({ account_history: { history: [receive(SEND_A.toLowerCase(), raw, 1_800_000_000)] }, receivable: { blocks: "" } });
    const after = await call("check_payment", { address: GENESIS, amount_raw: raw });
    expect(after.json.matches).toHaveLength(1);
    expect(after.json.matches[0]).toMatchObject({ send_hash: SEND_A, pocketed: true });
    expect(after.json.matches[0].explorer).toBe(`https://nanexplorer.com/nano/blocks/${SEND_A}`);
  });

  it("finds a receivable payment to an account that was never opened", async () => {
    // rainstorm.city answers account_history this way for an account with no blocks
    const raw = "500000000000000000000000000000";
    node({ account_history: { error: "Account not found" }, receivable: { blocks: { [SEND_A]: { amount: raw, source: GENESIS } } } });
    const r = await call("check_payment", { address: GENESIS, amount_raw: raw });
    expect(r.isError).toBe(false);
    expect(r.json.paid).toBe(true);
    expect(r.json.matches[0].send_hash).toBe(SEND_A);
  });

  it("still reports any other node error from account_history", async () => {
    node({ account_history: { error: "Bad account number" }, receivable: { blocks: "" } });
    const r = await call("check_payment", { address: GENESIS, amount_raw: "1" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("Bad account number");
  });

  it("does not match a different amount, an older or an unconfirmed transfer", async () => {
    const raw = "2500234" + "0".repeat(24);
    node({
      account_history: {
        history: [
          receive(SEND_A, raw.replace(/0$/, "1"), 1_800_000_000),
          receive(SEND_B, raw, 1_000),
          receive("D".repeat(64), raw, 1_800_000_000, "false"),
        ],
      },
      receivable: { blocks: "" },
    });
    const r = await call("check_payment", { address: GENESIS, amount_raw: raw, since: 1_700_000_000 });
    expect(r.json.paid).toBe(false);
    expect(r.json.matches).toHaveLength(0);
  });

  it("does not match a receive a proxy reports unconfirmed as the JSON boolean false", async () => {
    // A node answers confirmed as the string "false"; some RPC proxies turn it into a boolean.
    const raw = "2500234" + "0".repeat(24);
    node({
      account_history: { history: [{ ...receive(SEND_A, raw, 1_800_000_000), confirmed: false }] },
      receivable: { blocks: "" },
    });
    const r = await call("check_payment", { address: GENESIS, amount_raw: raw, since: 1_700_000_000 });
    expect(r.json.paid).toBe(false);
  });

  it("does not count an undated pocketed receive as newer than since", async () => {
    // node.somenano.com answered local_timestamp "0" for these pre-2019 receives (recorded 2026-12-24,
    // Natrium donation account heights 1-67); a receivable entry has no time and still counts
    const raw = "100644" + "0".repeat(27);
    node({ account_history: { history: [receive(SEND_B, raw, 0)] }, receivable: { blocks: "" } });
    const old = await call("check_payment", { address: GENESIS, amount_raw: raw, since: 1_700_000_000 });
    expect(old.json.paid).toBe(false);

    node({ account_history: { history: [receive(SEND_B, raw, 0)] }, receivable: { blocks: { [SEND_A]: { amount: raw, source: GENESIS } } } });
    const pending = await call("check_payment", { address: GENESIS, amount_raw: raw, since: 1_700_000_000 });
    expect(pending.json.matches.map((m: any) => m.send_hash)).toEqual([SEND_A]);
  });

  it("sends JSON RPC to the configured node", async () => {
    node({ account_balance: { balance: "1000000000000000000000000000000", receivable: "0" } });
    const r = await call("get_account_balance", { address: GENESIS });
    expect(r.json).toMatchObject({ balance_xno: "1", receivable_xno: "0" });
    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe("https://node.somenano.com/proxy");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body)).toMatchObject({ action: "account_balance", account: GENESIS });
  });

  it("reports a node error as a tool error", async () => {
    node({ block_info: { error: "Block not found" } });
    const r = await call("get_block", { hash: SEND_A });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("Block not found");
  });
});
