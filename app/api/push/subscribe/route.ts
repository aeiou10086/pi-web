import { addSubscription, isPushSubscription } from "@/lib/web-push";
import { getLocalePlugin } from "@/lib/i18n/registry";

export const dynamic = "force-dynamic";

interface SubscribeRequestBody {
  subscription?: unknown;
  publicKey?: string;
  locale?: string;
}

// POST /api/push/subscribe - register a browser push subscription. Upserts by
// endpoint, so the client can safely re-send its subscription on every load.
export async function POST(req: Request): Promise<Response> {
  let body: SubscribeRequestBody;
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  if (typeof body?.publicKey !== "string" || !body.publicKey.trim()) {
    return Response.json({ error: "Missing publicKey. Refresh the page and register push again." }, { status: 400 });
  }
  if (!isPushSubscription(body.subscription)) {
    return Response.json({ error: "Invalid push subscription" }, { status: 400 });
  }

  const locale = typeof body.locale === "string" ? getLocalePlugin(body.locale)?.id ?? "en" : "en";
  const registered = await addSubscription({
    endpoint: body.subscription.endpoint,
    keys: body.subscription.keys,
    locale,
  }, body.publicKey);
  if (!registered) return Response.json({ error: "Push configuration changed or unavailable" }, { status: 409 });
  return Response.json({ ok: true });
}
