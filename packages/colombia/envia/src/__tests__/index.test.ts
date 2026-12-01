import { describe, it, expect, vi, beforeEach } from "vitest";

let listToolsHandler: Function;
let callToolHandler: Function;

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

process.env.ENVIA_API_TOKEN = "test-token";

const mockFetch = vi.fn();
global.fetch = mockFetch as any;

const jsonResponse = (body: unknown, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  text: () => Promise.resolve(JSON.stringify(body)),
});

const call = (name: string, args: Record<string, unknown>) =>
  callToolHandler({ params: { name, arguments: args } });

const address = {
  name: "Tienda Demo",
  phone: "3001234567",
  street: "Calle 10 # 43-12",
  city: "05001000",
  state: "AN",
  postalCode: "050021",
};

const box = {
  type: "box",
  content: "Ropa",
  amount: 1,
  declaredValue: 85000,
  lengthUnit: "CM",
  weightUnit: "KG",
  weight: 1.2,
  dimensions: { length: 30, width: 20, height: 10 },
};

beforeEach(async () => {
  vi.resetModules();
  listToolsHandler = undefined as any;
  callToolHandler = undefined as any;
  mockFetch.mockReset();
  global.fetch = mockFetch as any;
  await import("../index.js");
});

describe("mcp-envia", () => {
  it("should register 9 tools", async () => {
    const result = await listToolsHandler();
    expect(result.tools).toHaveLength(9);
  });

  it("locate_city_co posts to /locate without auth and forces country CO", async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ city: "08758000", name: "SOLEDAD", state: "AT" }));

    const result = await call("locate_city_co", { city: "Soledad", state: "AT" });

    const [url, opts] = mockFetch.mock.calls[0];
    expect(url).toBe("https://api.envia.com/locate");
    expect(opts.method).toBe("POST");
    expect(opts.headers.Authorization).toBeUndefined();
    expect(JSON.parse(opts.body)).toEqual({ city: "Soledad", state: "AT", country: "CO" });
    expect(result.content[0].text).toContain("08758000");
  });

  it("list_carriers defaults to Colombia, domestic, parcel", async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ success: true, data: [] }));

    await call("list_carriers", {});

    const [url, opts] = mockFetch.mock.calls[0];
    expect(url).toBe("https://queries.envia.com/available-carrier/CO/0/1");
    expect(opts.method).toBe("GET");
    expect(opts.headers.Authorization).toBe("Bearer test-token");
  });

  it("list_services passes country and carrier as query params", async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ data: [] }));

    await call("list_services", { carrier: "servientrega" });

    expect(mockFetch.mock.calls[0][0]).toBe("https://queries.envia.com/service?country_code=CO&carrier=servientrega");
  });

  it("get_rates fills Colombia defaults (country CO, currency COP)", async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ meta: "rate", data: [] }));

    await call("get_rates", { origin: address, destination: address, packages: [box], carrier: "coordinadora" });

    const [url, opts] = mockFetch.mock.calls[0];
    expect(url).toBe("https://api.envia.com/ship/rate/");
    const body = JSON.parse(opts.body);
    expect(body.origin.country).toBe("CO");
    expect(body.destination.country).toBe("CO");
    expect(body.settings.currency).toBe("COP");
    expect(body.shipment).toEqual({ type: 1, carrier: "coordinadora" });
  });

  it("get_rates does not force COP for international shipments", async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ meta: "rate", data: [] }));

    await call("get_rates", {
      origin: address,
      destination: { ...address, country: "MX", city: "Monterrey", state: "NL" },
      packages: [box],
      carrier: "dhl",
    });

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.settings).toBeUndefined();
  });

  it("create_label sends carrier, service and default print settings", async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ meta: "generate", data: [{ trackingNumber: "123" }] }));

    await call("create_label", {
      origin: address, destination: address, packages: [box], carrier: "servientrega", service: "ground",
    });

    const [url, opts] = mockFetch.mock.calls[0];
    expect(url).toBe("https://api.envia.com/ship/generate/");
    const body = JSON.parse(opts.body);
    expect(body.shipment).toEqual({ type: 1, carrier: "servientrega", service: "ground" });
    expect(body.settings).toEqual({ printFormat: "PDF", printSize: "PAPER_4X6", currency: "COP" });
  });

  it("track_shipments maps tracking_numbers to trackingNumbers", async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ meta: "track", data: [] }));

    await call("track_shipments", { tracking_numbers: ["A1", "B2"] });

    const [url, opts] = mockFetch.mock.calls[0];
    expect(url).toBe("https://api.envia.com/ship/generaltrack/");
    expect(JSON.parse(opts.body)).toEqual({ trackingNumbers: ["A1", "B2"] });
  });

  it("cancel_shipment sends carrier and trackingNumber", async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ meta: "cancel", data: { balanceReturned: true } }));

    await call("cancel_shipment", { carrier: "tcc", tracking_number: "999" });

    expect(JSON.parse(mockFetch.mock.calls[0][1].body)).toEqual({ carrier: "tcc", trackingNumber: "999" });
  });

  it("schedule_pickup builds the nested pickup object", async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ meta: "pickup", data: [] }));

    await call("schedule_pickup", {
      origin: address, carrier: "coordinadora", tracking_numbers: ["1", "2"],
      date: "2026-12-03", time_from: 9, time_to: 17, total_packages: 2, total_weight: 3,
    });

    const [url, opts] = mockFetch.mock.calls[0];
    expect(url).toBe("https://api.envia.com/ship/pickup/");
    const body = JSON.parse(opts.body);
    expect(body.origin.country).toBe("CO");
    expect(body.shipment.carrier).toBe("coordinadora");
    expect(body.shipment.pickup).toEqual({
      weightUnit: "KG", totalWeight: 3, totalPackages: 2, date: "2026-12-03",
      timeFrom: 9, timeTo: 17, carrier: "coordinadora", trackingNumbers: ["1", "2"],
    });
  });

  it("surfaces Envia errors returned with HTTP 200 and meta: error", async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ meta: "error", error: { code: 1149, message: "Address cannot be validated." } }));

    const result = await call("locate_city_co", { city: "Nowhere", state: "AT" });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("1149");
    expect(result.content[0].text).toContain("Address cannot be validated.");
  });

  it("surfaces HTTP errors", async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ message: "Unauthorized" }, 401));

    const result = await call("track_shipments", { tracking_numbers: ["X"] });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("Envia API 401");
  });
});
