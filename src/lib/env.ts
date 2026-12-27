/** Server-side env access. Never import from client components.
 * All values are trimmed: vars set via CLI pipes can carry trailing CR/LF
 * (Windows), which breaks strict comparisons and HTTP headers. */
function clean(name: string): string {
  // `echo $x | vercel env add` on Windows stores the line ending as the
  // LITERAL four characters \r\n, which trim() does not touch.
  return (process.env[name] ?? "").replace(/(\\r)?\\n$/, "").trim();
}

function required(name: string): string {
  const v = clean(name);
  if (!v) throw new Error(`Missing required env var: ${name}`);
  return v;
}

export const env = {
  hubspotToken: () => required("HUBSPOT_TOKEN"),
  hubspotPortalId: () => clean("HUBSPOT_PORTAL_ID") || "148349267",
  supabaseUrl: () => required("NEXT_PUBLIC_SUPABASE_URL"),
  supabaseAnonKey: () => required("NEXT_PUBLIC_SUPABASE_ANON_KEY"),
  supabaseServiceKey: () => required("SUPABASE_SERVICE_ROLE_KEY"),
  swApiBaseUrl: () => clean("SW_API_BASE_URL"),
  swApiKey: () => clean("SILENT_WITNESS_API_KEY"),
  posthogKey: () => clean("POSTHOG_API_KEY"),
  posthogProjectId: () => clean("POSTHOG_PROJECT_ID"),
  posthogHost: () => clean("POSTHOG_HOST") || "https://us.posthog.com",
  slackWebhookUrl: () => clean("SLACK_WEBHOOK_URL"),
  /** Slack Bot token (`xoxb-...`) with `chat:write`, `users:read`, `users:read.email`
   * so daily call-prep can DM each rep individually and post to a channel ID. */
  slackBotToken: () => clean("SLACK_BOT_TOKEN"),
  /** Channel MQL posts go to, by #name or ID; the bot must be able to post there. */
  slackMarketingChannel: () => clean("SLACK_MARKETING_CHANNEL") || "#marketing",
  /** Slack App Signing Secret (Basic Information -> App Credentials) used to
   * verify HMAC-SHA256 signatures on incoming `/api/webhooks/slack` events. */
  slackSigningSecret: () => clean("SLACK_SIGNING_SECRET"),
  /** Optional Slack channel ID (e.g. `C0123456789`) for the combined daily
   * call-prep digest when using `SLACK_BOT_TOKEN`. */
  slackCallPrepChannelId: () => clean("SLACK_CALL_PREP_CHANNEL_ID"),
  /** Optional dedicated webhook for the combined call-prep channel digest;
   * falls back to `SLACK_WEBHOOK_URL` (#sales) when unset. */
  slackCallPrepWebhookUrl: () => clean("SLACK_CALL_PREP_WEBHOOK_URL") || clean("SLACK_WEBHOOK_URL"),
  cronSecret: () => clean("CRON_SECRET"),
  /** Bearer token the investor data room presents to GET /api/investor. */
  investorFeedToken: () => clean("INVESTOR_FEED_TOKEN"),
  /** `?k=` value that unlocks the public /share/* pages (no dashboard login). */
  planShareKey: () => clean("PLAN_SHARE_KEY"),
  /** Meta Graph token with leads_retrieval + pages_show_list + pages_read_engagement. */
  metaAccessToken: () => required("META_ACCESS_TOKEN"),
  metaPageId: () => clean("META_PAGE_ID") || "852956741232072",
  /** Token for the ad account's Insights (spend). Only needs `ads_read`, so a
   * never-expiring system-user token can go here even while the leads token
   * above has to be re-minted. Falls back to META_ACCESS_TOKEN. */
  metaAdsToken: () => clean("META_ADS_TOKEN") || required("META_ACCESS_TOKEN"),
  /** Every ad account whose spend and ads the dashboard reports, summed.
   * act_993053423296349 "SW" is the one FlyTech runs; act_28858447950500592
   * "SW In-House" (December 2026) is the in-house campaign's, which FlyTech
   * cannot see. `META_AD_ACCOUNT_IDS` (comma-separated) overrides the list;
   * the older single `META_AD_ACCOUNT_ID` is still honoured on its own. */
  metaAdAccountIds: (): string[] => {
    const listed = (clean("META_AD_ACCOUNT_IDS") || clean("META_AD_ACCOUNT_ID"))
      .split(",").map((s) => s.trim()).filter(Boolean)
      .map((id) => (id.startsWith("act_") ? id : `act_${id}`));
    return listed.length ? [...new Set(listed)] : ["act_993053423296349", "act_28858447950500592"];
  },
  /** HubSpot writes are gated: nothing is written unless explicitly enabled. */
  hubspotWritesEnabled: () => clean("HUBSPOT_APPLY") === "true",
  /** Anthropic key for transcript extraction (Read.ai call notes). */
  anthropicApiKey: () => clean("ANTHROPIC_API_KEY"),
  // Anthropic RETIRES models (claude-sonnet-4-5 went on 2026-11-30 and every
  // call 404'd). claude-sonnet-5-5 is promised until at least 2027-09-28;
  // see docs.anthropic.com/en/docs/about-claude/model-deprecations.
  anthropicModel: () => clean("ANTHROPIC_MODEL") || "claude-sonnet-5-5",
  /** Read.ai webhook signing keys (base64, shown once when each webhook is
   * created). Comma-separated: every Read.ai user webhook has its own key,
   * so one per rep pointing at the same URL. Verifies `X-Read-Signature`. */
  readaiWebhookSecrets: () => clean("READAI_WEBHOOK_SECRET").split(",").map((s) => s.trim()).filter(Boolean),
  /** Shared token carried in the webhook URL (`?token=`). Lets the endpoint
   * be locked down before Read.ai's signing key is in place. */
  readaiWebhookToken: () => clean("READAI_WEBHOOK_TOKEN"),
  /** Key carried by the link a rep opens to connect their Read.ai account
   * (`/api/readai/connect?key=`). Separate from the webhook token so a
   * connect link can be handed out, or rotated, without touching the
   * webhooks; it only lets a silentwitness.ai Read.ai user attach themselves. */
  readaiConnectKey: () => clean("READAI_CONNECT_KEY"),
  /** OAuth client for the Read.ai REST API (history import). Registered once
   * with dynamic client registration; the redirect URI must match exactly. */
  readaiClientId: () => clean("READAI_CLIENT_ID"),
  readaiClientSecret: () => clean("READAI_CLIENT_SECRET"),
  readaiRedirectUri: () => clean("READAI_REDIRECT_URI") || "https://gtm-dashboard-fawn.vercel.app/api/readai/oauth/callback",
  /** Key carried in the URL Apollo posts revealed phone numbers to
   * (`/api/webhooks/apollo?key=`). Unset, that endpoint refuses everything. */
  apolloWebhookKey: () => clean("APOLLO_WEBHOOK_KEY"),
  /** Resend API key: the one way this app can send an email (a new user's
   * dashboard login). Vercel SENSITIVE, so it pulls as empty locally. */
  resendApiKey: () => clean("RESEND_API_KEY"),
  /** Mercury API token, read-only, `secret-token:` prefix included. Unset, the
   * Executive page simply has no Finance section. */
  mercuryApiKey: () => clean("MERCURY_API_KEY"),
  /** OpenAI API key for GPT-Live-1.2 voice agent sessions (`POST /v1/live/sessions`). */
  openaiApiKey: () => clean("OPENAI_API_KEY"),
  /** Recall.ai API key for dispatching interactive Google Meet voice bots. */
  recallApiKey: () => clean("RECALL_API_KEY"),
  /** Recall.ai API region (e.g. `us-west-2`, `us-east-1`, `eu-central-1`). */
  recallRegion: () => clean("RECALL_REGION") || "us-west-2",
  /** Public base URL of this dashboard deployment (used for Recall bot webpage URLs). */
  appBaseUrl: () => clean("APP_BASE_URL") || "https://gtm-dashboard-fawn.vercel.app",
  /** Public wss:// base URL of the Fly.io video relay (e.g. `wss://sw-meet-relay.fly.dev`). */
  meetVideoRelayUrl: () => clean("MEET_VIDEO_RELAY_URL"),
  /** Shared secret authenticating Recall and bot viewers against the video relay. */
  meetVideoRelaySecret: () => clean("MEET_VIDEO_RELAY_SECRET"),
  /** True on Vercel (build and runtime, every environment). */
  isVercel: () => Boolean(clean("VERCEL")),
};

/** Gate for every `/api/cron/*` route. Vercel calls them with
 * `Authorization: Bearer <CRON_SECRET>`.
 *
 * - Secret set: the header must match.
 * - Secret unset ON VERCEL: refuse everything. An unconfigured production
 *   deployment must fail closed, not run full syncs for anyone who finds the
 *   URL.
 * - Secret unset locally: allow, so `curl localhost:3000/api/cron/...` works
 *   in dev without configuration.
 *
 * Returns the 401 response to send, or null when the request may proceed. */
export function cronUnauthorized(req: { headers: { get(name: string): string | null } }): Response | null {
  const secret = env.cronSecret();
  const ok = secret
    ? req.headers.get("authorization") === `Bearer ${secret}`
    : !env.isVercel();
  if (ok) return null;
  const body = secret ? { error: "unauthorized" } : { error: "unauthorized: CRON_SECRET is not set" };
  return Response.json(body, { status: 401 });
}
