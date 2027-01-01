import { z } from "zod";

export const network = z.enum(["base", "ethereum", "arbitrum", "solana"]);
export type Network = z.infer<typeof network>;

export const usdc = {
  base: { id: "evm:8453", address: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913" },
  ethereum: { id: "evm:1", address: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48" },
  arbitrum: { id: "evm:42161", address: "0xaf88d065e77c8cc2239327c5edb3a432268e5831" },
  solana: { id: "solana:mainnet", address: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v" },
};

export const amount = z.string().regex(/^(0|[1-9]\d{0,11})(\.\d{1,6})?$/);
export const positive = amount.refine(s => /[1-9]/.test(s), "Expected a positive USDC amount");
export const count = z.number().int().min(1).max(500);

export function units(value: string, decimals = 6): bigint {
  const [whole, fraction = ""] = value.split(".");
  return BigInt(whole + fraction.padEnd(decimals, "0"));
}

export function display(raw: bigint, decimals = 6): string {
  const digits = raw.toString().padStart(decimals + 1, "0");
  if (!decimals) return digits;
  const fraction = digits.slice(-decimals).replace(/0+$/, "");
  return digits.slice(0, -decimals) + (fraction ? "." + fraction : "");
}

export function editor(chain: Network) {
  const path = chain === "solana" ? "solana-bulk-payments" : chain + "/bulk-payments";
  return {
    network: chain, token: "USDC", decimals: 6, address: usdc[chain].address,
    wallet: chain === "solana" ? "Solana" : "Safe",
    review: "https://www.bitpont.com/treasury/" + path + "/",
    note: "Open the editor separately. Check recipients, asset, balances and fees before signing.",
  };
}

export function budget(chain: Network, values: string[], available?: string) {
  const total = values.reduce((sum, value) => sum + units(value), 0n);
  const gap = available === undefined ? undefined : total - units(available);
  return {
    ...editor(chain), recipients: values.length, total: display(total),
    shortfallBeforeFees: gap === undefined ? undefined : display(gap > 0n ? gap : 0n),
  };
}

// Bitpont's two-column import format. Only check structure, never infer address ownership.
export function checkCsv(chain: Network, csv: string) {
  const [header, ...rows] = csv.replace(/^\uFEFF/, "").replace(/\r?\n$/, "").split(/\r?\n/);
  if (header !== "address,amount" || !count.safeParse(rows.length).success) {
    throw new Error("Use address,amount followed by 1 to 500 unquoted payment rows.");
  }
  const seen = new Set<string>();
  const values = rows.map((row, i) => {
    const [address, value, ...extra] = row.split(",");
    const solana = chain === "solana";
    const shape = solana ? /^[1-9A-HJ-NP-Za-km-z]{32,44}$/ : /^0x[0-9a-fA-F]{40}$/;
    if (extra.length || !shape.test(address) || /^(0x0{40}|1{32})$/.test(address)
      || !positive.safeParse(value).success) {
      throw new Error("Check address and positive USDC amount on line " + (i + 2));
    }
    const key = solana ? address : address.toLowerCase();
    if (seen.has(key)) throw new Error("Duplicate recipient on line " + (i + 2));
    seen.add(key);
    return value;
  });
  return { ...budget(chain, values), scope: "Format, duplicates and total only. Addresses are unverified." };
}
