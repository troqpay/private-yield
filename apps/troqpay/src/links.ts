/**
 * The request a pasted payment link points to: the network's page (`…/r/<id>`),
 * a member app's link (`…#/pay/<id>`) or the id alone. The host does not matter:
 * the app opens the request from its own service and checks the payee's signature.
 */
export function requestIdOf(text: string): string | null {
  const value = text.trim();
  const match = /^([0-9a-f]{64})$/.exec(value) ?? /\/r\/([0-9a-f]{64})(?:[/?#]|$)/.exec(value) ?? /#\/pay\/([0-9a-f]{64})$/.exec(value);
  return match ? match[1] : null;
}
