import { fromYaml } from "@t3tools/shared/schemaYaml";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { BotRequestError, messageOf, request } from "./client";

const skillsDirectory = ".agents/skills";
const decodeHeader = Schema.decodeUnknownOption(
  fromYaml(Schema.Struct({ name: Schema.String, description: Schema.optional(Schema.String) })),
);

export type SkillDocument = { content: string; revision: string };
export type BotSkillFile = {
  path: string;
  name: string;
  description?: string;
  error?: string;
};

export function describeSkillFile(path: string, content: string): BotSkillFile {
  const fallbackName = path.split("/").at(-2) ?? path;
  const frontmatter = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?=\r?\n|$)/.exec(
    content,
  );
  const header =
    frontmatter?.[1] === undefined
      ? undefined
      : Option.getOrUndefined(decodeHeader(frontmatter[1]));
  const description = header?.description?.trim();
  return {
    path,
    name: header?.name.trim() || fallbackName,
    ...(description ? { description } : {}),
  };
}

export function skillFileEndpoint(botId: string, path: string) {
  return `/${botId}/file?path=${encodeURIComponent(path)}`;
}

export async function listBotSkillFiles(botId: string): Promise<BotSkillFile[]> {
  const entries = await request<{ entries: Array<{ name: string; kind: string }> }>(
    `/${botId}/files?path=${encodeURIComponent(skillsDirectory)}`,
  )
    .then((result) => result.entries)
    .catch((error: unknown) => {
      if (error instanceof BotRequestError && error.status === 404) return [];
      throw error;
    });
  const files = await Promise.all(
    entries
      .filter((entry) => entry.kind === "directory")
      .map(async ({ name }) => {
        const path = `${skillsDirectory}/${name}/SKILL.md`;
        try {
          const doc = await request<SkillDocument>(skillFileEndpoint(botId, path));
          return describeSkillFile(path, doc.content);
        } catch (error) {
          if (error instanceof BotRequestError && error.status === 404) return null;
          return { path, name, error: messageOf(error) };
        }
      }),
  );
  return files
    .filter((file): file is BotSkillFile => file !== null)
    .sort((a, b) => a.name.localeCompare(b.name));
}
