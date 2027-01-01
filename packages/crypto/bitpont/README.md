# Bitpont

Check how much USDC a payout run needs, compare incoming bridge quotes and open the matching [Bitpont payment editor](https://www.bitpont.com/treasury/bulk-payments/). This read-only stdio adapter supports Base, Ethereum, Arbitrum and Solana.

## Authentication

No API key, wallet or seed phrase is needed. The default API root is `https://www.bitpont.com/api/v1`. Set `BITPONT_BASE_URL` only for a trusted alternative such as your own mock. Quotes use mainnet market data. There is no sandbox or transaction submission in this adapter.

## Run locally

From the repository root, run `npm install` and `npm run build -w @codespar/mcp-bitpont`. Point your MCP client at the built file with an absolute path.

```json
{
  "mcpServers": {
    "bitpont": {
      "command": "node",
      "args": ["/path/to/mcp-dev-latam/packages/crypto/bitpont/dist/index.js"]
    }
  }
}
```

For Bitpont's full hosted tool set, see the [connection guide](https://www.bitpont.com/help/ai-agents/connect-bitpont-mcp/). Its Streamable HTTP endpoint is `https://www.bitpont.com/api/v1/mcp`.

## Tools (8)

| Tool | Example arguments |
|---|---|
| `list_payment_networks` | `{}` |
| `check_usdc` | `{"network":"base"}` |
| `quote_sol_swap` | `{"sell":"SOL","amount":"0.25"}` |
| `quote_usdc_bridge` | `{"source":"base","destination":"solana","amount":"100"}` |
| `compare_usdc_bridges` | `{"sources":["arbitrum","solana"],"destination":"base","amount":"100"}` |
| `budget_usdc_payouts` | `{"network":"base","amounts":["70.10","40.20"],"available":"10.30"}` |
| `split_usdc_budget` | `{"network":"base","total":"100","recipients":3}` |
| `check_payout_csv` | `{"network":"base","csv":"address,amount\n0x0000000000000000000000000000000000000001,1.25"}` (fixture only) |

## Example workflow

1. The budget example identifies a 100 USDC shortfall before fees. Choose a funding source you control. Compare the minimum USDC received with that shortfall. A 100 USDC input may deliver less than 100 USDC.
2. Check any extra source fee separately in its own asset. A catalog match does not guarantee a route. Quotes use 50 basis points of slippage and expire within 20 seconds. Open the review link to enter the amount and request a fresh quote.
3. For mass payments, use a plain two-column CSV with the header `address,amount` and 1–500 unique recipient rows. Use decimal USDC amounts with at most six fractional digits. The format check detects duplicates and basic address shape only. Verify each recipient independently. Equal splits leave any remainder unallocated.
4. Open the returned Base, Ethereum or Arbitrum Safe editor, or the Solana editor. Import the original file yourself and confirm the network, USDC contract or mint, total and fees in the wallet.

The last three tools run locally without HTTP. An MCP host may log inputs or share them with a model. Use amounts alone for private payroll. Never enter private keys or personal details. Quote calls send asset identifiers, network, amount and slippage to the configured API. Review links contain no recipient data, amount or tracking parameters.

Bitpont is operated by [LiMiT](https://www.bitpont.com/about/) and may [earn fees](https://www.bitpont.com/fees/). The adapter cannot sign or send transactions.

## Tests

Run `npx vitest run packages/crypto/bitpont`. Tests use an in-memory MCP client and mocked HTTP.

## Enterprise

[CodeSpar Enterprise](https://codespar.dev/enterprise) provides additional governance options for teams.

## License

MIT
