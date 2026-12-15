import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { resolveCorsOrigin } from "../src/index.ts";

describe("CORS origin matching", () => {
  it("allows localhost origins by default and rejects untrusted origins", () => {
    assert.equal(resolveCorsOrigin("http://localhost:3000"), "http://localhost:3000");
    assert.equal(resolveCorsOrigin("http://127.0.0.1:8080"), "http://127.0.0.1:8080");
    assert.equal(resolveCorsOrigin("https://evil.example.com"), null);
    assert.equal(resolveCorsOrigin(undefined), null);
  });

  it("supports custom corsOrigins allowlists", () => {
    assert.equal(
      resolveCorsOrigin("https://app.internal.test", ["https://*.internal.test"]),
      "https://app.internal.test",
    );
    assert.equal(resolveCorsOrigin("https://demo.example.com", ["https://*.internal.test"]), null);
  });
});
