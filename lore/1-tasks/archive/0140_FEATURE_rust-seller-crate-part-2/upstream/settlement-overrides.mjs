/* global Buffer, console, fetch, process, setTimeout */
// A seller on @x402/express 2.34.0 with an `upto` route behind a fake facilitator: for each
// Settlement-Overrides value a route may set, what /settle is asked and what the buyer gets.
// Upstream has no Stellar `upto` server scheme, so the exact one stands in under the name `upto`,
// copying receiverAuthorizer from /supported as the EVM and SVM `upto` schemes copy theirs.
import http from "node:http";
import express from "express";
import { HTTPFacilitatorClient } from "@x402/core/server";
import { paymentMiddleware, x402ResourceServer, setSettlementOverrides } from "@x402/express";
import { ExactStellarScheme } from "@x402/stellar/exact/server";

const AUTHORIZER = "GAVE5V5IOMNNBOZXGZSQOP447L2QLCG6ELIIPO6CFJLGZVY4YIK3KKRP";
const PAYER = "GAZQTB6FZ6O7GPATG3OXCV5PPI3Y62RVF7GEKXF3P53VJPLKLBQSZFKG";
const HASH = "6bd72a6ef6a77a7dc08e501bd4849b6c28ad88cceabb51a4fd105673949412a2";
const supported = {
  kinds: [{ x402Version: 2, scheme: "exact", network: "stellar:testnet", extra: { areFeesSponsored: true } }, { x402Version: 2, scheme: "upto", network: "stellar:testnet", extra: { areFeesSponsored: true, receiverAuthorizer: AUTHORIZER } }],
  extensions: [], signers: { "stellar:*": [AUTHORIZER] },
};
class UptoStandIn extends ExactStellarScheme {
  scheme = "upto";
  async enhancePaymentRequirements(requirements, kind, keys) {
    const enhanced = await super.enhancePaymentRequirements(requirements, kind, keys);
    return { ...enhanced, extra: { ...enhanced.extra, receiverAuthorizer: kind.extra.receiverAuthorizer } };
  }
}

let settles = [];
const fake = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/supported") return res.end(JSON.stringify(supported));
    if (req.url === "/verify") return res.end(JSON.stringify({ isValid: true, payer: PAYER }));
    const sent = JSON.parse(body);
    settles.push(sent);
    const amount = sent.paymentRequirements.amount;
    // The spec's SettlementResponse: the amount charged, and no transaction for a zero amount.
    res.end(JSON.stringify({ success: true, payer: PAYER, transaction: amount === "0" ? "" : HASH, network: "stellar:testnet", amount }));
  });
});
await new Promise((r) => fake.listen(0, r));
const server = new x402ResourceServer(new HTTPFacilitatorClient({ url: `http://127.0.0.1:${fake.address().port}` }))
  .register("stellar:testnet", new UptoStandIn())
  .register("stellar:testnet", new ExactStellarScheme());

// name → what the route does to its answer. `raw` writes the header as it is.
const cases = {
  "none": null,
  "atomic": { amount: "1250" },
  "the-maximum": { amount: "10000" },
  "zero": { amount: "0" },
  "over-the-maximum": { amount: "10001" },
  "percent": { amount: "50%" },
  "percent-two-decimals": { amount: "12.34%" },
  "percent-floored": { amount: "33.33%" },
  "percent-three-decimals": { amount: "12.345%" },
  "percent-over": { amount: "100.01%" },
  "percent-hundred": { amount: "100%" },
  "dollars": { amount: "$0.0005" },
  "dollars-truncated": { amount: "$0.00012345678" },
  "dollars-over": { amount: "$0.002" },
  "negative": { amount: "-5" },
  "empty": { amount: "" },
  "not-a-number": { amount: "abc" },
  "a-decimal": { amount: "0.5" },
  "a-json-number": { amount: 500 },
  "spaces": { amount: " 1250 " },
  "leading-plus": { amount: "+1250" },
  "hex": { amount: "0x10" },
  "no-amount-field": { other: "1" },
  "amount-null": { amount: null },
  "not-json": { raw: "amount=1250" },
  "json-string": { raw: "\"1250\"" },
  "json-array": { raw: "[\"1250\"]" },
  "error-status": { amount: "1250", status: 400 },
};
const accepts = { scheme: "upto", price: "$0.001", network: "stellar:testnet", payTo: "GDPBXAO27ZR2M2TM6DVG5IVJ5D3C6DLHPE5FXYXKAUTM6XKPIACDAIH3" };
const app = express();
const routes = Object.fromEntries(Object.keys(cases).map((n) => [`GET /${n}`, { accepts }]));
// The same header on a route priced with `exact`: upstream applies it whatever the scheme.
routes["GET /exact/atomic"] = { accepts: { ...accepts, scheme: "exact" } };
app.use(paymentMiddleware(routes, server));
app.get("/exact/atomic", (req, res) => { setSettlementOverrides(res, { amount: "1250" }); res.json({ ok: true }); });
for (const [name, c] of Object.entries(cases)) {
  app.get(`/${name}`, (req, res) => {
    if (c?.raw !== undefined) res.setHeader("Settlement-Overrides", c.raw);
    else if (c) setSettlementOverrides(res, Object.fromEntries(Object.entries(c).filter(([k]) => k !== "status")));
    res.status(c?.status ?? 200).json({ ok: true });
  });
}
const seller = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
const base = `http://127.0.0.1:${seller.address().port}`;
await new Promise((r) => setTimeout(r, 300));
const decode = (v) => (v ? JSON.parse(Buffer.from(v, "base64").toString()) : null);

const out = { supported, terms: null, cases: [] };
cases["exact/atomic"] = { amount: "1250" };
for (const [name, c] of Object.entries(cases)) {
  const unpaid = await fetch(`${base}/${name}`);
  const required = decode(unpaid.headers.get("payment-required"));
  out.terms ??= required.accepts[0];
  const payment = Buffer.from(JSON.stringify({ x402Version: 2, accepted: required.accepts[0], payload: { authorization: "AAAA" } })).toString("base64");
  const scheme = required.accepts[0].scheme;
  settles = [];
  const paid = await fetch(`${base}/${name}`, { headers: { "PAYMENT-SIGNATURE": payment } });
  const header = c?.raw !== undefined ? c.raw : c ? JSON.stringify(Object.fromEntries(Object.entries(c).filter(([k]) => k !== "status"))) : null;
  out.cases.push({
    name,
    scheme,
    header,
    routeStatus: c?.status ?? 200,
    settledAmount: settles.length ? settles[0].paymentRequirements.amount : null,
    payloadKeptTheMaximum: settles.length ? settles[0].paymentPayload.accepted.amount === required.accepts[0].amount : null,
    status: paid.status,
    paymentResponse: decode(paid.headers.get("payment-response")),
    overridesHeaderSent: paid.headers.has("settlement-overrides"),
    body: await paid.json().catch(() => null),
  });
}
console.log(JSON.stringify(out, null, 2));
process.exit(0);
