# MCP Envia

MCP server for **[Envia.com](https://envia.com)**, a multi-carrier shipping platform. In Colombia it gives one API for carriers such as Servientrega, Coordinadora, Interrapidísimo, TCC and Deprisa (the exact list depends on your Envia account; use `list_carriers`).

It is Colombia-first: `country` defaults to `CO`, prices default to `COP` for domestic shipments, and `locate_city_co` turns a city name into the 8-digit DANE code that Envia requires for Colombian addresses.

## Quick Start

```bash
# Use a sandbox token first
export ENVIA_API_TOKEN="your-token"
export ENVIA_SANDBOX="true"

# Run via stdio
npx tsx packages/colombia/envia/src/index.ts

# Run via HTTP
npx tsx packages/colombia/envia/src/index.ts --http
```

Claude Desktop config:

```json
{
  "mcpServers": {
    "envia": {
      "command": "npx",
      "args": ["-y", "@codespar/mcp-envia"],
      "env": { "ENVIA_API_TOKEN": "your-token", "ENVIA_SANDBOX": "true" }
    }
  }
}
```

## Environment Variables

| Variable | Required | Description |
|----------|----------|-------------|
| `ENVIA_API_TOKEN` | Yes | API token (Bearer). Sandbox and production use different tokens |
| `ENVIA_SANDBOX` | No | `"true"` to use `api-test.envia.com` and `queries.test.envia.com` |
| `ENVIA_BASE_URL` | No | Override the Shipping API host |
| `ENVIA_QUERIES_URL` | No | Override the Queries API host |
| `MCP_HTTP` | No | Set to `"true"` to enable HTTP transport |
| `MCP_PORT` | No | HTTP port (default: 3000) |

## Tools (9)

| Tool | Purpose |
|---|---|
| `locate_city_co` | Resolve a Colombian city name to its 8-digit DANE code |
| `list_states` | List departments/states with their 2- and 3-letter codes |
| `list_carriers` | List carriers available from a country (default CO, domestic, parcel) |
| `list_services` | List services by country, optionally for one carrier |
| `get_rates` | Quote a shipment with a carrier |
| `create_label` | Generate a label (guía); returns tracking number and label URL |
| `track_shipments` | Track one or more shipments |
| `cancel_shipment` | Cancel (void) a label |
| `schedule_pickup` | Schedule a pickup (recolección) |

## Example: quote Medellín → Barranquilla

1. `locate_city_co` with `{ "city": "Medellín", "state": "AN" }` and `{ "city": "Barranquilla", "state": "AT" }` to get the DANE codes.
2. `list_carriers` to see which carriers your account can use in Colombia.
3. `get_rates` with both addresses (using the DANE codes as `city`), your packages and a `carrier`.
4. `create_label` with the `carrier` and `service` you picked.

For cash on delivery (contraentrega), add `{ "service": "cash_on_delivery", "data": { "amount": 85000 } }` to the package's `additionalServices`, in both `get_rates` and `create_label`.

## Authentication

Set these environment variables before launching the server:

- `ENVIA_API_TOKEN` *(required, secret)* — API token for Envia

Create tokens in your Envia account (see [API Token](https://docs.envia.com/docs/authentication)). `locate_city_co` works without a token.

## API Reference

- [Envia API docs](https://docs.envia.com)

---

## Enterprise

Need governance, budget limits, and audit trails for agent payments? [CodeSpar Enterprise](https://codespar.dev/enterprise) adds policy engine, payment routing, and compliance templates on top of these MCP servers.

## License

MIT
