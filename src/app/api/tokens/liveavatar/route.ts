/** POST /api/tokens/liveavatar — WICK OS token minter (see src/tokens/tokenMinter.ts). */
import { handleMint } from "../../../../tokens/tokenMinter";

export async function POST(request: Request): Promise<Response> {
  return handleMint("liveavatar", request);
}
