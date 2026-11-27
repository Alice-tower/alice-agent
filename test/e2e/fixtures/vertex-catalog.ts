import assert from "node:assert/strict";

// Preloaded by the test backend. Its SDK never contacts Google during the desktop tests.
const networkFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.origin === "https://oauth2.googleapis.com") {
    assert.equal(url.pathname, "/token");
    return Response.json({ access_token: "vertex-desktop-fixture", token_type: "Bearer", expires_in: 3_600 });
  }
  if (url.origin === "https://aiplatform.googleapis.com") {
    assert.equal(url.pathname, "/v1beta1/publishers/google/models");
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer vertex-desktop-fixture");
    return Response.json({ publisherModels: ["gemini-4-neon", "gemini-4-argon"].map(id => ({ name: `publishers/google/models/${id}` })) });
  }
  assert.ok(!url.hostname.endsWith(".googleapis.com"), "Unexpected Google endpoint in the Vertex desktop fixture");
  return networkFetch(input, init);
};
