import { useAtomValue } from "@effect/atom-react";
import * as Atom from "effect/reactivity/Atom";
import { botRequest, messageOf, subscribeIdentityChanges } from "./client";
import type { DeliveryProject } from "./delivery";

interface Member {
  botId: string;
  permission: "read" | "contribute";
  spaceId?: string | null;
}
export interface Resource {
  id: string;
  type: "git" | "link";
  key: string;
  purpose: string;
}
export interface ProjectFields {
  id: string;
  name: string;
  slug: string;
  aliases: string[];
  description: string;
  spaceId: string | null;
  ownerBotId: string;
  collaborators: Member[];
  resources: Resource[];
  status: "active" | "paused" | "archived";
}
export interface Project extends ProjectFields, DeliveryProject {}
interface ProjectList {
  projects: Project[];
  writesEnabled: boolean;
  sync: {
    enabled: boolean;
    state: string;
    lastSyncAt: string | null;
    paused?: boolean;
    degraded?: boolean;
    conflict?: boolean | { file: string; reason: string } | null;
  };
}

interface ProjectListing {
  result?: ProjectList;
  error: string;
  reload: () => void;
}

const refreshInterval = 30_000;
const visibleProjectsAtom = Atom.family((botId: string) =>
  Atom.make((get): ProjectListing => {
    let requestId = 0;
    let pending = false;
    let result: ProjectList | undefined;

    function read({ background = false } = {}) {
      const id = ++requestId;
      pending = true;
      void botRequest<ProjectList>(botId, "/projects?includeArchived=1").then(
        (data) => {
          if (id !== requestId) return;
          pending = false;
          result = data;
          get.setSelf({ result, error: "", reload });
        },
        (error: unknown) => {
          if (id !== requestId) return;
          pending = false;
          if (!background) result = undefined;
          get.setSelf({ ...(result && { result }), error: messageOf(error), reload });
        },
      );
    }

    function reload() {
      get.setSelf({ ...(result && { result }), error: "", reload });
      read();
    }

    get.addFinalizer(
      subscribeIdentityChanges(() => {
        result = undefined;
        reload();
      }),
    );
    const timer = setInterval(() => {
      if (!pending && !document.hidden) read({ background: true });
    }, refreshInterval);
    get.addFinalizer(() => {
      requestId++;
      clearInterval(timer);
    });
    read();
    return { error: "", reload };
  }).pipe(Atom.setIdleTTL(refreshInterval)),
);

export const useVisibleProjects = (botId: string) => useAtomValue(visibleProjectsAtom(botId));
