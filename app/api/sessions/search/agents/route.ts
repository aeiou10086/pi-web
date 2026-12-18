import { agentSearchText } from "@/lib/session-reader";
import { MAX_SESSION_STATS_IDS } from "@/lib/session-stats";
import { NO_STORE, readSessionIdsRequest } from "@/lib/session-ids-request";

/** Only the family being filtered, in the same batches as the Agents panel's stats. */
export async function POST(req: Request) {
  const ids = await readSessionIdsRequest(req, MAX_SESSION_STATS_IDS);
  if (ids instanceof Response) return ids;
  const messages = Object.fromEntries(ids.map((id) => [id, agentSearchText(id)]));
  return Response.json({ messages }, { headers: NO_STORE });
}
