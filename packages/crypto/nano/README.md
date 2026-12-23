# @codespar/mcp-nano

> MCP server for **Nano (XNO)** — feeless, instant payments straight to a merchant's own address: payment requests, payment checks, balances and history

[![npm](https://img.shields.io/npm/v/@codespar/mcp-nano)](https://www.npmjs.com/package/@codespar/mcp-nano)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://opensource.org/licenses/MIT)

Nano transfers carry no network fee and confirm in about a second, so a R$ 5 or MX$ 50 payment arrives whole, across borders, without a processor in between. This server lets an agent quote an order in XNO, hand the buyer a `nano:` link, and confirm the payment on the ledger. It only **reads** the ledger and **builds** requests: it never holds a seed or private key and cannot move funds.

## Quick Start

### Claude Desktop

Add to `~/.config/claude/claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "nano": {
      "command": "npx",
      "args": ["-y", "@codespar/mcp-nano"]
    }
  }
}
```

No credentials needed: the default node is the public, keyless `https://node.somenano.com/proxy`.

### Claude Code

```bash
claude mcp add nano -- npx @codespar/mcp-nano
```

### Cursor / VS Code

Add to `.cursor/mcp.json` or `.vscode/mcp.json`:

```json
{
  "servers": {
    "nano": {
      "command": "npx",
      "args": ["-y", "@codespar/mcp-nano"]
    }
  }
}
```

## Tools (10)

| Tool | Purpose |
|---|---|
| `get_account_balance` | Confirmed balance and receivable (not yet pocketed) amount, in raw and XNO |
| `get_account_info` | Frontier, representative, block count, balance, open block |
| `get_account_history` | Latest sends and receives with amounts and counterparties |
| `list_receivable` | Incoming transfers not pocketed yet, with amount and sender |
| `get_block` | One block by hash, with an explorer link |
| `get_block_count` | Node block count and cemented count (is the node in sync?) |
| `create_payment_request` | Amount unique to an order, `nano:` URI and explorer link (no funds move) |
| `check_payment` | Did a transfer of exactly this amount arrive? Returns the send block hash |
| `validate_address` | Offline format + BLAKE2b checksum check, returns the public key |
| `convert_units` | XNO <-> raw (1 XNO = 10^30 raw), exact integer math |

## Accepting a payment

A Nano transfer has no memo field, so the **amount** identifies the order:

1. `create_payment_request` with the merchant's address, the price in XNO and the order number. The price is rounded up to 0.001 XNO and `order % 1000` millionths of an XNO are added (order 1234 at 2.5 XNO -> `2.500234` XNO). The result carries the exact raw amount and a `nano:` URI that Nault, Natrium and other wallets open with the amount filled in.
2. `check_payment` with the address, that raw amount and the order's creation time. It looks at the account's confirmed receive blocks and at transfers still receivable, so a payment is found whether or not the merchant's wallet has pocketed it, and both views report the same **send block hash**.
3. Store the send hash with the order and refuse a hash you have already used, so one transfer can never pay two orders.

## Authentication

None for the default public node. If you run your own node (`nano_node`) or use a provider that requires a key, set `NANO_RPC_URL` and, when needed, `NANO_RPC_KEY` (sent as the `Authorization` header).

## Environment Variables

| Variable | Required | Description |
|----------|----------|-------------|
| `NANO_RPC_URL` | No | Node RPC endpoint (default `https://node.somenano.com/proxy`) |
| `NANO_RPC_KEY` | No | Key sent as the `Authorization` header, for nodes that require one |
| `NANO_EXPLORER_URL` | No | Explorer base for links (default `https://nanexplorer.com/nano`) |

## Links

- [Nano](https://nano.org)
- [Nano RPC protocol](https://docs.nano.org/commands/rpc-protocol/)
- [Nanexplorer](https://nanexplorer.com)
- [MCP Dev LATAM](https://github.com/codespar/mcp-dev-latam)

## Enterprise

Need governance, budget limits, and audit trails for agent payments? [CodeSpar Enterprise](https://codespar.dev/enterprise) adds policy engine, payment routing, and compliance templates on top of these MCP servers.

## License

MIT
