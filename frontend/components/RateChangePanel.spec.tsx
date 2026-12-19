// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

vi.mock("@/lib/stellar", () => ({
  NETWORK_LABEL: "testnet",
  readPendingRateChange: vi.fn().mockResolvedValue(null),
  proposeStreamRateChange: vi.fn().mockResolvedValue(undefined),
  acceptStreamRateChange: vi.fn().mockResolvedValue(undefined),
}));

import RateChangePanel from "./RateChangePanel";

const roots: { root: Root; container: HTMLDivElement }[] = [];

afterEach(async () => {
  for (const { root, container } of roots.splice(0)) {
    await act(async () => root.unmount());
    container.remove();
  }
  localStorage.clear();
});

describe("RateChangePanel", () => {
  it("resets salary-band acknowledgement when the proposed amount is edited", async () => {
    const band = {
      id: "band-1",
      role: "Engineer",
      asset: "USDC",
      period: "monthly",
      min: "1000",
      max: "2592000",
      createdAt: 1,
    };
    localStorage.setItem("streampay:testnet:salaryBands", JSON.stringify([band]));
    localStorage.setItem("streampay:public:salaryBands", JSON.stringify([band]));

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push({ root, container });

    await act(async () => {
      root.render(
        <RateChangePanel
          streamId="7"
          sender="Gsender"
          recipient="Grecipient"
          address="Gsender"
          assetCode="USDC"
          decimals={6}
          signer={async (xdr) => xdr}
          onChanged={async () => undefined}
        />
      );
    });
    await act(async () => { await Promise.resolve(); });

    const amount = container.querySelector('input[id="new-rate-7"]') as HTMLInputElement;
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;

    await act(async () => {
      setValue.call(amount, "10000000");
      amount.dispatchEvent(new Event("input", { bubbles: true }));
    });

    let acknowledgement = container.querySelector('input[type="checkbox"]') as HTMLInputElement;
    expect(acknowledgement).toBeTruthy();
    await act(async () => acknowledgement.click());
    expect((container.querySelector('input[type="checkbox"]') as HTMLInputElement).checked).toBe(true);

    await act(async () => {
      setValue.call(amount, "20000000");
      amount.dispatchEvent(new Event("input", { bubbles: true }));
    });

    acknowledgement = container.querySelector('input[type="checkbox"]') as HTMLInputElement;
    expect(acknowledgement).toBeTruthy();
    expect(acknowledgement.checked).toBe(false);
  });
});
