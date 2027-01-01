import type { ServerProvider } from "@t3tools/contracts/server";

export function collectBotSkillSnapshots(
  cwd: string,
  scans: ReadonlyArray<{
    instanceId: ServerProvider["instanceId"];
    providers: ReadonlyArray<Pick<ServerProvider, "instanceId" | "workspaceSnapshots">>;
  }>,
) {
  return scans.flatMap(({ instanceId, providers }) => {
    const snapshot = providers
      .find((provider) => provider.instanceId === instanceId)
      ?.workspaceSnapshots?.find((item) => item.cwd === cwd && item.fallbackCwd === undefined);
    return snapshot ? [snapshot] : [];
  });
}
