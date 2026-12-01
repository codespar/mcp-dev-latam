#!/usr/bin/env node

/**
 * MCP Server for Envia.com — multi-carrier shipping aggregator with Colombian
 * coverage (Servientrega, Coordinadora, Interrapidísimo, TCC, Deprisa, and
 * others, depending on the account).
 *
 * Colombia-first defaults: country "CO" and currency "COP" when not given.
 * For Colombian addresses Envia expects `city` to be the 8-digit DANE code;
 * resolve it with `locate_city_co` before quoting or generating a label.
 *
 * Tools:
 * - locate_city_co:   Resolve a Colombian city name to its 8-digit DANE code
 * - list_states:      List states/departments (and their 2-letter codes) by country
 * - list_carriers:    List carriers available for a country and shipment type
 * - list_services:    List services by country, optionally for one carrier
 * - get_rates:        Quote a shipment with a carrier
 * - create_label:     Generate a shipping label (guía)
 * - track_shipments:  Track one or more shipments by tracking number
 * - cancel_shipment:  Cancel (void) a label
 * - schedule_pickup:  Schedule a carrier pickup (recolección)
 *
 * Environment:
 *   ENVIA_API_TOKEN    — API token (Bearer). Sandbox and production use different tokens.
 *   ENVIA_SANDBOX      — "true" to use Envia's sandbox hosts
 *   ENVIA_BASE_URL     — override the Shipping API host
 *   ENVIA_QUERIES_URL  — override the Queries API host
 *
 * Docs: https://docs.envia.com
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

const API_TOKEN = process.env.ENVIA_API_TOKEN || "";
const SANDBOX = process.env.ENVIA_SANDBOX === "true";
const BASE_URL = process.env.ENVIA_BASE_URL || (SANDBOX ? "https://api-test.envia.com" : "https://api.envia.com");
const QUERIES_URL = process.env.ENVIA_QUERIES_URL || (SANDBOX ? "https://queries.test.envia.com" : "https://queries.envia.com");

async function enviaRequest(baseUrl: string, method: string, path: string, body?: unknown, auth = true): Promise<unknown> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "Accept": "application/json",
  };
  if (auth) {
    if (!API_TOKEN) throw new Error("ENVIA_API_TOKEN is not set. Create a token in your Envia account (use a sandbox token with ENVIA_SANDBOX=true).");
    headers["Authorization"] = `Bearer ${API_TOKEN}`;
  }

  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data: unknown = text;
  try { data = text ? JSON.parse(text) : {}; } catch { /* keep raw text */ }
  if (!res.ok) {
    throw new Error(`Envia API ${res.status}: ${typeof data === "string" ? data : JSON.stringify(data)}`);
  }
  // Envia can answer 200 with { meta: "error", error: { code, message } }.
  if (data && typeof data === "object" && (data as any).meta === "error") {
    const e = (data as any).error || {};
    throw new Error(`Envia API error${e.code ? ` ${e.code}` : ""}: ${e.message || JSON.stringify(data)}`);
  }
  return data;
}

const shipApi = (method: string, path: string, body?: unknown, auth = true) => enviaRequest(BASE_URL, method, path, body, auth);
const queriesApi = (path: string) => enviaRequest(QUERIES_URL, "GET", path);

const ok = (data: unknown) => ({ content: [{ type: "text", text: JSON.stringify(data, null, 2) }] });

/** Fill Colombia-first defaults into an address without overriding given values. */
function withCountry(address: any): any {
  if (!address || typeof address !== "object") return address;
  return { country: "CO", ...address };
}

/** Default currency is COP when both ends are in Colombia. */
function defaultCurrency(origin: any, destination: any): string | undefined {
  const o = (origin?.country || "CO").toUpperCase();
  const d = (destination?.country || "CO").toUpperCase();
  return o === "CO" && d === "CO" ? "COP" : undefined;
}

function buildShipmentBody(args: any) {
  const origin = withCountry(args?.origin);
  const destination = withCountry(args?.destination);
  const shipment: any = { type: args?.shipment_type ?? 1, carrier: args?.carrier };
  if (args?.service) shipment.service = args.service;
  const settings: any = { ...(args?.settings || {}) };
  if (!settings.currency) {
    const cur = args?.currency || defaultCurrency(origin, destination);
    if (cur) settings.currency = cur;
  }
  const body: any = { origin, destination, packages: args?.packages, shipment };
  if (Object.keys(settings).length) body.settings = settings;
  if (args?.customs_settings) body.customsSettings = args.customs_settings;
  return body;
}

const addressSchema = (who: string) => ({
  type: "object",
  description: `${who} address. For Colombia, \`city\` must be the 8-digit DANE code from locate_city_co and \`state\` the 2-letter department code (see list_states). \`country\` defaults to CO.`,
  properties: {
    name: { type: "string", description: "Full name" },
    company: { type: "string", description: "Company name" },
    email: { type: "string", description: "Email" },
    phone: { type: "string", description: "Phone number" },
    street: { type: "string", description: "Street / address line (e.g. 'Calle 10 # 43-12')" },
    number: { type: "string", description: "Street number" },
    district: { type: "string", description: "Neighborhood (barrio)" },
    city: { type: "string", description: "City. Colombia: 8-digit DANE code (e.g. 05001000 for Medellín)" },
    state: { type: "string", description: "State/department code, 2-3 chars (e.g. AN, DC, VC)" },
    country: { type: "string", description: "ISO alpha-2 country code (default CO)" },
    postalCode: { type: "string", description: "Postal code (3-10 chars)" },
    reference: { type: "string", description: "Delivery reference / instructions" },
    identificationNumber: { type: "string", description: "Tax/ID number (NIT or cédula); required for international shipments" },
  },
  required: ["name", "phone", "street", "city", "state", "postalCode"],
});

const packagesSchema = {
  type: "array",
  description: "Packages to ship",
  items: {
    type: "object",
    properties: {
      type: { type: "string", enum: ["envelope", "box", "pallet", "full_truck_load"], description: "Package type" },
      content: { type: "string", description: "Content description" },
      amount: { type: "number", description: "Number of identical packages (>= 1)" },
      declaredValue: { type: "number", description: "Declared value" },
      lengthUnit: { type: "string", enum: ["CM", "IN"], description: "Length unit" },
      weightUnit: { type: "string", enum: ["KG", "LB"], description: "Weight unit" },
      weight: { type: "number", description: "Weight (>= 0.01)" },
      dimensions: {
        type: "object",
        properties: {
          length: { type: "number" },
          width: { type: "number" },
          height: { type: "number" },
        },
        required: ["length", "width", "height"],
      },
      additionalServices: {
        type: "array",
        description: "e.g. [{ service: 'cash_on_delivery', data: { amount: 85000 } }] for contraentrega. Send the same list to get_rates and create_label.",
        items: { type: "object" },
      },
      items: { type: "array", description: "Line items (required for international shipments)", items: { type: "object" } },
    },
    required: ["type", "content", "amount", "declaredValue", "lengthUnit", "weightUnit", "weight", "dimensions"],
  },
};

const MANAGED_TIER_HINT =
  "This open-source CodeSpar server calls the provider's API directly. CodeSpar's managed tier routes one interface across every LATAM provider with automatic failover, plus governance, CFO-grade audit, and a credential vault: https://codespar.dev/agents (npx -y @codespar/mcp serve).";

const server = new Server(
  { name: "mcp-envia", version: "0.1.0" },
  { capabilities: { tools: {} }, instructions: MANAGED_TIER_HINT }
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: "locate_city_co",
      description: "Resolve a Colombian city name to its 8-digit DANE code, which Envia requires as `city` for Colombian addresses. Call this before get_rates / create_label.",
      inputSchema: {
        type: "object",
        properties: {
          city: { type: "string", description: "City name, full or partial (e.g. 'Soledad', 'Medellín')" },
          state: { type: "string", description: "2-letter department code (e.g. AT for Atlántico, AN for Antioquia)" },
        },
        required: ["city", "state"],
      },
    },
    {
      name: "list_states",
      description: "List states/departments of a country with their 2- and 3-letter codes",
      inputSchema: {
        type: "object",
        properties: { country_code: { type: "string", description: "ISO alpha-2 country code (default CO)" } },
      },
    },
    {
      name: "list_carriers",
      description: "List carriers available from a country (e.g. Servientrega, Coordinadora, Interrapidísimo in CO)",
      inputSchema: {
        type: "object",
        properties: {
          country_code: { type: "string", description: "Origin country (default CO)" },
          international: { type: "boolean", description: "International shipments (default false)" },
          shipment_type: { type: "number", description: "1 = parcel (default), 2 = LTL, 3 = FTL" },
        },
      },
    },
    {
      name: "list_services",
      description: "List shipping services for a country, optionally for a single carrier",
      inputSchema: {
        type: "object",
        properties: {
          country_code: { type: "string", description: "ISO alpha-2 country code (default CO)" },
          carrier: { type: "string", description: "Carrier code (e.g. servientrega, coordinadora)" },
        },
      },
    },
    {
      name: "get_rates",
      description: "Quote a shipment with a carrier. Returns one rate per service with price, currency and delivery estimate.",
      inputSchema: {
        type: "object",
        properties: {
          origin: addressSchema("Origin"),
          destination: addressSchema("Destination"),
          packages: packagesSchema,
          carrier: { type: "string", description: "Carrier code to quote (see list_carriers)" },
          service: { type: "string", description: "Optional service code to quote only one service" },
          shipment_type: { type: "number", description: "1 = parcel (default), 2 = LTL, 3 = FTL" },
          currency: { type: "string", description: "Currency for prices (default COP for domestic Colombian shipments)" },
          settings: { type: "object", description: "Extra Envia `settings` passed through as-is" },
          customs_settings: { type: "object", description: "Envia `customsSettings` for international shipments" },
        },
        required: ["origin", "destination", "packages", "carrier"],
      },
    },
    {
      name: "create_label",
      description: "Generate a shipping label (guía) and charge it to the Envia balance. Use the carrier and service from get_rates. Returns trackingNumber, label URL and price.",
      inputSchema: {
        type: "object",
        properties: {
          origin: addressSchema("Origin"),
          destination: addressSchema("Destination"),
          packages: packagesSchema,
          carrier: { type: "string", description: "Carrier code from get_rates" },
          service: { type: "string", description: "Service code from get_rates" },
          shipment_type: { type: "number", description: "1 = parcel (default), 2 = LTL, 3 = FTL" },
          print_format: { type: "string", enum: ["PDF", "PNG", "ZPL", "ZPLII", "EPL"], description: "Label format (default PDF)" },
          print_size: { type: "string", enum: ["PAPER_4X6", "PAPER_7X4.75", "STOCK_4X6", "PAPER_LETTER"], description: "Label size (default PAPER_4X6)" },
          currency: { type: "string", description: "Currency (default COP for domestic Colombian shipments)" },
          settings: { type: "object", description: "Extra Envia `settings` passed through as-is" },
          customs_settings: { type: "object", description: "Envia `customsSettings` for international shipments" },
        },
        required: ["origin", "destination", "packages", "carrier", "service"],
      },
    },
    {
      name: "track_shipments",
      description: "Track one or more shipments by tracking number (status, history, estimated delivery)",
      inputSchema: {
        type: "object",
        properties: {
          tracking_numbers: { type: "array", items: { type: "string" }, description: "Tracking numbers (números de guía)" },
        },
        required: ["tracking_numbers"],
      },
    },
    {
      name: "cancel_shipment",
      description: "Cancel (void) a label. Returns whether the balance was refunded.",
      inputSchema: {
        type: "object",
        properties: {
          carrier: { type: "string", description: "Carrier code of the label" },
          tracking_number: { type: "string", description: "Tracking number of the label" },
          folio: { type: "string", description: "Optional reference ID" },
        },
        required: ["carrier", "tracking_number"],
      },
    },
    {
      name: "schedule_pickup",
      description: "Schedule a carrier pickup (recolección) for labels already generated with the same carrier and origin",
      inputSchema: {
        type: "object",
        properties: {
          origin: addressSchema("Pickup"),
          carrier: { type: "string", description: "Carrier code" },
          tracking_numbers: { type: "array", items: { type: "string" }, description: "Tracking numbers to pick up (same carrier and origin)" },
          date: { type: "string", description: "Pickup date, YYYY-MM-DD" },
          time_from: { type: "number", description: "Window start hour, 0-23 (e.g. 9)" },
          time_to: { type: "number", description: "Window end hour, 0-23 (e.g. 17)" },
          total_packages: { type: "number", description: "Number of packages" },
          total_weight: { type: "number", description: "Total weight" },
          weight_unit: { type: "string", enum: ["KG", "LB"], description: "Weight unit (default KG)" },
          instructions: { type: "string", description: "Instructions for the driver" },
          shipment_type: { type: "number", description: "1 = parcel (default)" },
        },
        required: ["origin", "carrier", "tracking_numbers", "date", "time_from", "time_to", "total_packages", "total_weight"],
      },
    },
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params as { name: string; arguments?: any };

  try {
    switch (name) {
      case "locate_city_co":
        // Public endpoint: Envia documents it without authentication.
        return ok(await shipApi("POST", "/locate", { city: args?.city, state: args?.state, country: "CO" }, false));

      case "list_states": {
        const params = new URLSearchParams({ country_code: (args?.country_code || "CO").toUpperCase() });
        return ok(await queriesApi(`/state?${params}`));
      }

      case "list_carriers": {
        const country = encodeURIComponent((args?.country_code || "CO").toUpperCase());
        const intl = args?.international ? 1 : 0;
        const type = Number(args?.shipment_type ?? 1);
        return ok(await queriesApi(`/available-carrier/${country}/${intl}/${type}`));
      }

      case "list_services": {
        const params = new URLSearchParams({ country_code: (args?.country_code || "CO").toUpperCase() });
        if (args?.carrier) params.set("carrier", args.carrier);
        return ok(await queriesApi(`/service?${params}`));
      }

      case "get_rates":
        return ok(await shipApi("POST", "/ship/rate/", buildShipmentBody(args)));

      case "create_label": {
        const body = buildShipmentBody(args);
        body.settings = {
          printFormat: args?.print_format || "PDF",
          printSize: args?.print_size || "PAPER_4X6",
          ...(body.settings || {}),
        };
        return ok(await shipApi("POST", "/ship/generate/", body));
      }

      case "track_shipments":
        return ok(await shipApi("POST", "/ship/generaltrack/", { trackingNumbers: args?.tracking_numbers }));

      case "cancel_shipment": {
        const body: any = { carrier: args?.carrier, trackingNumber: args?.tracking_number };
        if (args?.folio) body.folio = args.folio;
        return ok(await shipApi("POST", "/ship/cancel/", body));
      }

      case "schedule_pickup": {
        const pickup: any = {
          weightUnit: args?.weight_unit || "KG",
          totalWeight: args?.total_weight,
          totalPackages: args?.total_packages,
          date: args?.date,
          timeFrom: args?.time_from,
          timeTo: args?.time_to,
          carrier: args?.carrier,
          trackingNumbers: args?.tracking_numbers,
        };
        if (args?.instructions) pickup.instructions = args.instructions;
        return ok(await shipApi("POST", "/ship/pickup/", {
          origin: withCountry(args?.origin),
          shipment: { type: args?.shipment_type ?? 1, carrier: args?.carrier, pickup },
        }));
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
        const s = new Server({ name: "mcp-envia", version: "0.1.0" }, { capabilities: { tools: {} } }); (server as any)._requestHandlers.forEach((v: any, k: any) => (s as any)._requestHandlers.set(k, v)); (server as any)._notificationHandlers?.forEach((v: any, k: any) => (s as any)._notificationHandlers.set(k, v)); await s.connect(t);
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
