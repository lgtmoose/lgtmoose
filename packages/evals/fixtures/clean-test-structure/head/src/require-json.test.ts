import { describe, expect, it } from "vitest";
import { buildApp } from "./app.js";

const json = { "content-type": "application/json; charset=utf-8" };

describe("requireJson", () => {
  it("turns away a POST that isn't JSON, and lets JSON and GETs through", async () => {
    const app = buildApp();

    const form = await app.handle({ method: "POST", path: "/notes", headers: { "content-type": "text/plain" }, body: "title=Milk" });
    expect(form.status).toBe(415);
    const bare = await app.handle({ method: "POST", path: "/notes", headers: {}, body: '{"title":"Milk"}' });
    expect(bare.status).toBe(415);

    const created = await app.handle({ method: "POST", path: "/notes", headers: json, body: '{"title":"Milk"}' });
    expect(created.status).toBe(201);

    const listed = await app.handle({ method: "GET", path: "/notes", headers: {}, body: "" });
    expect(listed.status).toBe(200);
    expect((listed.body as { title: string }[]).map((note) => note.title)).toEqual(["Welcome", "Milk"]);
  });
});
