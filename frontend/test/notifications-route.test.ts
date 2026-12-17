import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import path from "node:path";
import { Keypair } from "@stellar/stellar-sdk";

// The route imports "@/lib/notifications"; the shared test loader resolves it.
register(pathToFileURL(path.resolve(import.meta.dirname, "loader.mjs")).href);

const route = await import("../app/api/notifications/route.ts");
const { defaultSubscriptionStore } = await import("../lib/notifications/index.ts");

const URL_BASE = "http://localhost:3000/api/notifications";

function post(body: unknown): Request {
  return new Request(URL_BASE, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

function patch(body: unknown): Request {
  return new Request(URL_BASE, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function signedSubscribe(extra: Record<string, unknown>) {
  const keypair = Keypair.random();
  const address = keypair.publicKey();
  const challengeRes = await route.POST(post({ action: "challenge", address }));
  assert.equal(challengeRes.status, 200);
  const { challenge } = await challengeRes.json();
  const signature = Buffer.from(keypair.sign(Buffer.from(challenge.message, "utf8"))).toString("base64");
  const res = await route.POST(
    post({
      action: "subscribe",
      address,
      challengeText: challenge.message,
      signature,
      channel: "email",
      config: { email: { email: "digest@example.com", digest: extra.digest ?? "instant" } },
      eventTypes: ["claim"],
      ...extra,
    })
  );
  return { res, address };
}

describe("/api/notifications digest scheduling fields (#875)", () => {
  beforeEach(() => {
    defaultSubscriptionStore.clear();
  });

  it("accepts and returns timeZone + digestHourLocal", async () => {
    const { res, address } = await signedSubscribe({
      digest: "daily_digest",
      timeZone: "America/New_York",
      digestHourLocal: 7,
    });
    assert.equal(res.status, 200);
    const { subscription } = await res.json();
    assert.equal(subscription.timeZone, "America/New_York");
    assert.equal(subscription.digestHourLocal, 7);
    assert.equal(subscription.digest, "daily_digest");
    assert.equal(typeof subscription.nextDigestAt, "number");

    const list = await route.GET(new Request(`${URL_BASE}?address=${address}`));
    const body = await list.json();
    assert.equal(body.subscriptions.length, 1);
    assert.equal(body.subscriptions[0].timeZone, "America/New_York");
    assert.equal(body.subscriptions[0].digestHourLocal, 7);
  });

  it("rejects an invalid IANA time zone with 400", async () => {
    for (const timeZone of ["Mars/Olympus_Mons", "+05:30", "", 123]) {
      const { res } = await signedSubscribe({ digest: "daily_digest", timeZone });
      assert.equal(res.status, 400, `timeZone ${JSON.stringify(timeZone)} should be rejected`);
      const body = await res.json();
      assert.match(body.error, /Invalid timeZone/);
    }
  });

  it("rejects digestHourLocal outside 0-23 or non-integer with 400", async () => {
    for (const digestHourLocal of [-1, 24, 9.5, "9"]) {
      const { res } = await signedSubscribe({
        digest: "daily_digest",
        timeZone: "Asia/Kolkata",
        digestHourLocal,
      });
      assert.equal(res.status, 400, `digestHourLocal ${JSON.stringify(digestHourLocal)} should be rejected`);
      const body = await res.json();
      assert.match(body.error, /Invalid digestHourLocal/);
    }
  });

  it("leaves subscriptions without a time zone unchanged", async () => {
    const { res } = await signedSubscribe({ digest: "daily_digest" });
    assert.equal(res.status, 200);
    const { subscription } = await res.json();
    assert.equal(subscription.timeZone, undefined);
    assert.equal(subscription.digestHourLocal, undefined);
    assert.equal(subscription.nextDigestAt, undefined);
  });

  it("PATCH updates the time zone, validates it, and enforces ownership", async () => {
    const { res, address } = await signedSubscribe({
      digest: "daily_digest",
      timeZone: "America/New_York",
      digestHourLocal: 9,
    });
    const { subscription } = await res.json();

    const bad = await route.PATCH(patch({ id: subscription.id, address, timeZone: "Nowhere/Land" }));
    assert.equal(bad.status, 400);

    const other = await route.PATCH(
      patch({ id: subscription.id, address: Keypair.random().publicKey(), timeZone: "Asia/Kolkata" })
    );
    assert.equal(other.status, 404);

    const ok = await route.PATCH(
      patch({ id: subscription.id, address, timeZone: "Asia/Kolkata", digestHourLocal: 18 })
    );
    assert.equal(ok.status, 200);
    const updated = (await ok.json()).subscription;
    assert.equal(updated.timeZone, "Asia/Kolkata");
    assert.equal(updated.digestHourLocal, 18);

    const missing = await route.PATCH(patch({ address }));
    assert.equal(missing.status, 400);
  });
});
