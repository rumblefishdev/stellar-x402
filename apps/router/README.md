# Router

One address for every network's facilitator (ADR 0016). The facilitator runs once per network;
the router sends each request to the right one:

- `POST /verify` and `POST /settle`: to the facilitator of the network the body's
  `paymentRequirements.network` names, forwarded unchanged, once. A body whose network can't be
  read gets the router's own 400. A network the router doesn't list goes to the default network's
  facilitator, which answers `invalid_network`. A facilitator that can't be reached gives a 502 at
  once, never a retry or another network.
- `GET /discovery/*`: to the network the `network` query names, or the default network.
- `GET /health`: every network's own `/health`, keyed by network; 200 when the default network is
  ready, 503 otherwise.
- `GET /supported`: every network's answer merged into one, each network's fee account under its
  own id; a facilitator that is down keeps its last answer.

The networks and the default network are in `src/main.ts`. `pnpm test` runs the router against
fake facilitators.
