import { describe, expect, it } from "vitest";
import { SEARCH_MODEL_ID } from "../src/index.js";

describe("SEARCH_MODEL_ID", () => {
  it("is granite-embedding-30m-english at its pinned revision", () => {
    expect(SEARCH_MODEL_ID).toBe(
      "ibm-granite/granite-embedding-30m-english@9b5b096411652ec1189c68fcfb90d0a82c5b45af",
    );
  });
});
