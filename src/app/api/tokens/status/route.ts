/** GET /api/tokens/status — which providers are configured (no key values). */
import { minterStatus } from "../../../../tokens/tokenMinter";

export async function GET(): Promise<Response> {
  return Response.json(minterStatus());
}
