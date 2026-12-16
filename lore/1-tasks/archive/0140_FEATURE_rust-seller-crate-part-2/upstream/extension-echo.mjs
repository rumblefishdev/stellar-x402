/* global console, process */
// Verdicts of @x402/core's x402ResourceServer.validateExtensions for a seller that advertises
// the bazaar block, over echoes a buyer's client may send. Prints the fixture as JSON.
import { x402ResourceServer } from "@x402/core/server";
import { bazaarResourceServerExtension } from "@x402/extensions/bazaar";
import { readFileSync } from "node:fs";

const required = JSON.parse(readFileSync(process.argv[2], "utf8"));
const server = new x402ResourceServer();
server.registerExtension(bazaarResourceServerExtension);
const bazaar = required.extensions.bazaar;
const clone = (v) => JSON.parse(JSON.stringify(v));
const edit = (fn) => { const copy = clone(bazaar); fn(copy); return { bazaar: copy }; };

const cases = [
  ["no extensions field", undefined],
  ["an empty extensions object", {}],
  ["the advertised block, unchanged", { bazaar: clone(bazaar) }],
  ["the block with its keys in another order", { bazaar: Object.fromEntries(Object.entries(clone(bazaar)).reverse()) }],
  ["info only, without the schema", { bazaar: { info: clone(bazaar.info) } }],
  ["another schema: the schema is not compared", edit((b) => { b.schema = { changed: true }; })],
  ["a key the buyer added inside info", edit((b) => { b.info.input.note = "mine"; })],
  ["a key the buyer added next to info", edit((b) => { b.note = "mine"; })],
  ["a changed value inside info", edit((b) => { b.info.input.queryParams.city = "Paris"; })],
  ["a changed method", edit((b) => { b.info.input.method = "POST"; })],
  ["a missing key inside info", edit((b) => { delete b.info.input.queryParams; })],
  ["a missing output", edit((b) => { delete b.info.output; })],
  ["an integer written as a decimal", edit((b) => { b.info.output.example.tempC = 14.0; })],
  ["a number changed", edit((b) => { b.info.output.example.tempC = 15; })],
  ["a number as a string", edit((b) => { b.info.output.example.tempC = "14"; })],
  ["a null in place of an object", edit((b) => { b.info.input = null; })],
  ["an array in place of an object", edit((b) => { b.info.input = []; })],
  ["the bazaar block as a string", { bazaar: "bazaar" }],
  ["the bazaar block as null", { bazaar: null }],
  ["the info without its wrapper", { bazaar: clone(bazaar.info) }],
  ["an extension the seller did not advertise", { other: { info: { anything: 1 } }, bazaar: clone(bazaar) }],
  ["only an extension the seller did not advertise", { other: { info: { anything: 1 } } }],
  ["a builder code with the server's field", { "builder-code": { info: { a: "seller", s: ["buyer"] } } }],
  ["a builder code with the buyer's field only", { "builder-code": { info: { s: ["buyer"] } } }],
  ["a builder code that is not an object", { "builder-code": "x" }],
];

const out = cases.map(([name, extensions]) => {
  const payment = { x402Version: 2, accepted: required.accepts[0], payload: {} };
  if (extensions !== undefined) payment.extensions = extensions;
  const verdict = server.validateExtensions(required, payment);
  return { name, extensions: extensions ?? null, valid: verdict.valid };
});
console.log(JSON.stringify({ advertised: required.extensions, cases: out }, null, 2));
