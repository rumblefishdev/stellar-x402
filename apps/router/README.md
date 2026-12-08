# Router

One address for every network's facilitator (ADR 0016). The facilitator runs once per network;
the router sends each request to the right one:

- `POST /verify` and `POST /settle`: to the facilitator of the network the body's
  `paymentRequirements.network` names, forwarded unchanged, once. A body the router can't read a
  network from (not JSON, compressed, or naming none) goes to the default network's facilitator,
  which answers it as it answers any malformed request. A body past the facilitator's 65,536 bytes
  gets the router's own 413 `payload_too_large`. A network the router doesn't list gets the
  router's own `invalid_network`, shaped as a facilitator's. A facilitator that can't be reached
  gives a 502 at once, never a retry or another network.
- `GET /discovery/*`: to the network the `network` query names, or the default network, also
  when the query names a network the router doesn't list.
- `GET /health`: the default network's own `/health` fields on top, and every network's own
  `/health` under `networks`; 200 when the default network is ready, 503 otherwise.
- `GET /supported`: every network's answer merged into one, each network's fee account under its
  own id; a facilitator that is down keeps its last answer. Before any facilitator has answered,
  503 with `Retry-After: 5`.

A stop works as a facilitator's (ADR 0011): from the signal a new `/settle` gets 503
`shutting_down` with `Retry-After: 5`, the other routes are still served, the settles in flight get
their answers, and then the router closes; requests still open get 15 s before their connections
are cut.

The networks and the default network are in `src/main.ts`. `pnpm test` runs the router against
fake facilitators.
