import { describe, it, expect, vi, beforeEach } from "vitest";

// ---------------------------------------------------------------------------
// Capture MCP handlers by mocking the SDK
// ---------------------------------------------------------------------------
let listToolsHandler: Function;
let callToolHandler: Function;

vi.mock("@modelcontextprotocol/sdk/server/index.js", () => {
  class FakeServer {
    constructor() {}
    setRequestHandler(schema: any, handler: Function) {
      if (JSON.stringify(schema).includes("tools/list")) {
        listToolsHandler = handler;
      }
      if (JSON.stringify(schema).includes("tools/call")) {
        callToolHandler = handler;
      }
    }
    connect() {
      return Promise.resolve();
    }
  }
  return { Server: FakeServer };
});

vi.mock("@modelcontextprotocol/sdk/server/stdio.js", () => ({
  StdioServerTransport: class {},
}));

process.env.MERCADO_PAGO_ACCESS_TOKEN = "test-mercado-pago-token";

const mockFetch = vi.fn();
global.fetch = mockFetch as any;

beforeEach(async () => {
  vi.resetModules();
  listToolsHandler = undefined as any;
  callToolHandler = undefined as any;
  mockFetch.mockReset();
  mockFetch.mockImplementation(async () => new Response(JSON.stringify({ id: 1 }), { status: 201 }));
  global.fetch = mockFetch as any;
  await import("../index.js");
});

const call = (name: string, args: Record<string, unknown>) =>
  callToolHandler({ params: { name, arguments: args } });

const sentKeys = () =>
  mockFetch.mock.calls.map(([, init]) => new Headers(init.headers).get("X-Idempotency-Key"));

const PAYMENT = { amount: 10, description: "Order 1", payer_email: "buyer@example.com" };

const MONEY_TOOLS = [
  {
    tool: "create_payment",
    args: { ...PAYMENT, payment_method_id: "master", token: "card-token" },
    url: "https://api.mercadopago.com/v1/payments",
  },
  {
    tool: "create_pix_payment",
    args: PAYMENT,
    url: "https://api.mercadopago.com/v1/payments",
  },
  {
    tool: "create_refund",
    args: { paymentId: "123", amount: 5 },
    url: "https://api.mercadopago.com/v1/payments/123/refunds",
  },
];

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------
describe("mcp-mercado-pago idempotency", () => {
  it.each(MONEY_TOOLS)("$tool asks the agent for an idempotency_key", async ({ tool }) => {
    const { tools } = await listToolsHandler();
    const { inputSchema } = tools.find((t: any) => t.name === tool);
    expect(inputSchema.properties).toHaveProperty("idempotency_key");
    expect(inputSchema.required).toContain("idempotency_key");
  });

  it.each(MONEY_TOOLS)("$tool sends it as a header, not in the body", async ({ tool, args, url }) => {
    const result = await call(tool, { ...args, idempotency_key: "order-1" });
    expect(result.isError).toBeFalsy();
    expect(mockFetch.mock.calls[0][0]).toBe(url);
    expect(sentKeys()).toEqual(["order-1"]);
    expect(mockFetch.mock.calls[0][1].body).not.toContain("order-1");
  });

  it.each(MONEY_TOOLS)("$tool repeats the same key when a call got no answer", async ({ tool, args }) => {
    mockFetch.mockRejectedValueOnce(new TypeError("fetch failed"));
    const first = await call(tool, { ...args, idempotency_key: "order-1" });
    const second = await call(tool, { ...args, idempotency_key: "order-1" });
    expect(first.isError).toBe(true);
    expect(second.isError).toBeFalsy();
    expect(sentKeys()).toEqual(["order-1", "order-1"]);
  });

  it.each(MONEY_TOOLS)("$tool still sends a key for callers that leave it out", async ({ tool, args }) => {
    await call(tool, args);
    await call(tool, args);
    const [first, second] = sentKeys();
    expect(first).toBeTruthy();
    expect(second).toBeTruthy();
    expect(first).not.toBe(second);
  });

  it("sends no key when it only reads", async () => {
    await call("get_payment", { paymentId: "123" });
    expect(sentKeys()).toEqual([null]);
  });
});
