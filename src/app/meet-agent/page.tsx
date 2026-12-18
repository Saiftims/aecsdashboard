import { env } from "@/lib/env";
import { buildViewerVideoWsUrl, resolvePersona, verifyMeetAgentToken } from "@/lib/meet-agent";
import { MeetAgentClient } from "@/components/meet-agent-client";

export const dynamic = "force-dynamic";

export default async function MeetAgentPage({
  searchParams,
}: {
  searchParams: Promise<{ token?: string }>;
}) {
  const { token } = await searchParams;
  const secret = env.cronSecret();
  const payload = verifyMeetAgentToken(token, secret);

  if (!payload || !token) {
    return (
      <main className="min-h-screen w-full bg-zinc-950 text-zinc-300 flex items-center justify-center p-6">
        <div className="text-center space-y-2">
          <p className="text-base font-medium text-white">Unauthorized meet agent session</p>
          <p className="text-xs text-zinc-500">A valid signed session token is required.</p>
        </div>
      </main>
    );
  }

  const persona = resolvePersona(payload.persona, {
    botName: payload.botName,
    voice: payload.voice,
    speechEagerness: payload.speechEagerness,
  });

  const relayUrl = env.meetVideoRelayUrl();
  const relaySecret = env.meetVideoRelaySecret();
  const videoRelayWsUrl =
    payload.videoRoom && relayUrl && relaySecret
      ? buildViewerVideoWsUrl(relayUrl, payload.videoRoom, relaySecret)
      : null;

  return (
    <MeetAgentClient
      token={token}
      botName={persona.botName}
      roleLabel={persona.roleLabel}
      videoRelayWsUrl={videoRelayWsUrl}
    />
  );
}
