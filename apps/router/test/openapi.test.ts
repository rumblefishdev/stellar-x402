import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { generateOpenApi } from "../scripts/openapi.js";

it("openapi.json is the document the registrations generate", () => {
  const committed: unknown = JSON.parse(
    readFileSync(new URL("../openapi.json", import.meta.url), "utf8"),
  );
  expect(committed, "openapi.json is stale: run pnpm -C apps/router openapi").toEqual(
    generateOpenApi(),
  );
});
