// A business pays a link it got from inside its own app: it pastes the link and
// the app opens the request. Both member apps read the same kinds of link.
import { describe, expect, it } from "vitest";
import { requestIdOf as reference } from "../apps/reference-client/src/links";
import { requestIdOf as troqpay } from "../apps/troqpay/src/links";

const ID = "9f72a1cff8348bc22f57d42783ce1f0121c414d9b71cba9a17444357c7a851b2";

describe.each([
  ["troqpay", troqpay],
  ["reference-client", reference],
])("%s reads a pasted payment link", (_, read) => {
  it("takes the network's page, a member app's link or the id alone", () => {
    expect(read(`https://network-testnet.up.railway.app/r/${ID}`)).toBe(ID);
    expect(read(`  https://umbu.example/r/${ID}?from=mail \n`)).toBe(ID);
    expect(read(`https://app.example/#/pay/${ID}`)).toBe(ID);
    expect(read(ID)).toBe(ID);
  });

  it("refuses anything else", () => {
    for (const text of ["", "hello", `https://network-testnet.up.railway.app/r/${ID.slice(1)}`, `https://x.example/r/${ID}0`, ID.toUpperCase(), `${ID}#more`, `https://x.example/#/verify/${ID}`])
      expect(read(text)).toBeNull();
  });
});
