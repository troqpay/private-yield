// What the browser client checks before it trusts the network service: the
// service's own address and deployment, and the share quote.
import { describe, expect, it } from "vitest";

import { checkService, TESTNET } from "../src/client/deployment.ts";
import { PrivatePayError } from "../src/client/errors.ts";
import { QUOTE_TOLERANCE_BPS, quoteProblem, sharesFor, toUnits } from "../src/requests/index.ts";
import { readDeployment } from "../../../services/network/src/config.ts";

const SERVICE = "https://network.example";
const announced = { profiles: ["privatepay/1"], service: SERVICE, settlements: [TESTNET.settlement] };
const codeOf = (run: () => unknown) => {
  try {
    run();
    return "ok";
  } catch (error) {
    if (error instanceof PrivatePayError) return error.code;
    throw error;
  }
};

describe("the service a client talks to", () => {
  it("ships the same deployment the service reads", () => {
    expect(TESTNET.settlement).toEqual(readDeployment().settlement);
  });

  it("accepts a service that answers for its own address and settles in the known pool", () => {
    expect(codeOf(() => checkService(SERVICE, announced, TESTNET))).toBe("ok");
    expect(codeOf(() => checkService(`${SERVICE}/`, { ...announced, service: `${SERVICE}/v1` }, TESTNET))).toBe("ok");
  });

  it.each([
    ["another profile", { profiles: ["privatepay/2"] }, "UnknownProfile"],
    // A session proof made for this audience would open a session at the other service.
    ["another address", { service: "https://network.other" }, "WrongService"],
    ["no address", { service: "not a url" }, "WrongService"],
    ["another pool", { settlements: [{ ...TESTNET.settlement, pool: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" }] }, "WrongNetwork"],
    ["another share", { settlements: [{ ...TESTNET.settlement, asset: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" }] }, "WrongNetwork"],
    ["no settlement", { settlements: [] }, "WrongNetwork"],
  ])("refuses a service with %s", (_, change, code) => {
    expect(codeOf(() => checkService(SERVICE, { ...announced, ...change }, TESTNET))).toBe(code);
  });
});

describe("the quote a payer accepts", () => {
  // Testnet values of 17 December 2026.
  const price = { supply: 1_002_390_000_000n, funds: 1_003_124_455_781n };
  const fair = sharesFor(toUnits("250.0000000"), price.supply, price.funds);

  it("accepts the fair number of shares and a price that moved within the tolerance", () => {
    expect(quoteProblem({ amount: "250.0000000", shares: fair.toString() }, "250.0000000", price)).toBeNull();
    const moved = fair + (fair * QUOTE_TOLERANCE_BPS) / 10_000n;
    expect(quoteProblem({ amount: "250.0000000", shares: moved.toString() }, "250.0000000", price)).toBeNull();
  });

  it("refuses more shares than the amount is worth, another amount and a malformed quote", () => {
    const greedy = fair + (fair * QUOTE_TOLERANCE_BPS) / 10_000n + 2n;
    expect(quoteProblem({ amount: "250.0000000", shares: greedy.toString() }, "250.0000000", price)).toBe("the quote asks for more than the amount is worth");
    expect(quoteProblem({ amount: "2500.0000000", shares: fair.toString() }, "250.0000000", price)).toBe("the quote is for another amount");
    expect(quoteProblem({ amount: "250.0000000", shares: "-1" }, "250.0000000", price)).toBe("the quote is malformed");
  });
});
