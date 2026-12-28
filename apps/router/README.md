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
- `POST /links/challenge` and `POST /links/proof`: to the facilitator of the network the body's
  `network` names, since a seller's links live in each network's own database (ADR 0018). A body
  naming no network goes to the default network's facilitator, which refuses it; one past 65,536
  bytes gets the router's own 413 `payload_too_large`, and a network the router doesn't list its
  own 400 `invalid_network`.
- `GET /discovery/*`: to the network the `network` query names, or the default network, also
  when the query names a network the router doesn't list.
- `GET /health`: the default network's own `/health` fields on top, and every network's own
  `/health` under `networks`; 200 when the default network is ready, 503 otherwise. A network
  that doesn't answer shows `ready: false` and `error: "unreachable"`; the cause is in the log.
- `GET /supported`: every network's answer merged into one, each network's fee account under its
  own id. A network that doesn't answer keeps its last answer in the list, so a seller on the other
  network starts. The router reads them once at its start too. Until every network has answered
  once since then, 503 `facilitator_unavailable` with `Retry-After: 5`, never a list short of a
  network, which a seller's server would take as the truth at its start.
- `GET /openapi.json`: the API's description ([`openapi.json`](openapi.json), copied into the
  router's image), readable from any origin, with no facilitator asked. The API hub's reference page
  reads it (task 0197).

A path matches as on a facilitator: in any letter case, with or without one slash at its end.

A stop works as a facilitator's (ADR 0011): from the signal a new `/settle` gets 503
`shutting_down` with `Retry-After: 5`, the other routes are still served, the settles in flight get
their answers, and then the router closes; requests still open get 15 s before their connections
are cut.

The networks and the default network are in `src/main.ts`; the router refuses to start when the
default network isn't in the table. `LISTEN_HOST` names where it listens: on the server its name
on the tunnel's network alone, so a facilitator, which shares a network with the router, can't
call it as a client; unset, every interface. Its log lines go to stdout as JSON with `time`, `level` and `event`,
as the facilitator's, and with `network` and the failure's cause where a line is about one network. `pnpm test` runs the router against
fake facilitators.
