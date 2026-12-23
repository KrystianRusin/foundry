import { lstatSync, readFileSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { bundledLanguages, bundledLanguagesAlias, createHighlighter, type BundledLanguage, type Highlighter } from "shiki";

const suppression = /@ts-(ignore|nocheck|expect-error)|eslint-disable|biome-ignore|\bnoqa\b|type:\s*ignore|pylint:\s*disable|noinspection|nolint|rubocop:disable|shellcheck disable/i;
const permitted = [
  /^#!/,
  /SPDX-License-Identifier|copyright/i,
  /https?:\/\//,
  /prettier-ignore/,
  /^\/\/\/\s*<reference/,
  /^\/\/go:(build|embed|generate)/,
  /^#\s*syntax=/,
  /@vitest-environment/,
];
const prose = new Set(["markdown", "md", "mdx", "json", "json5", "jsonc", "txt", "csv", "svg", "log"]);
const byName: Record<string, BundledLanguage> = { Dockerfile: "dockerfile", Makefile: "makefile" };
const commentScope = /^(comment|string\.quoted\.docstring)/;
const plain = "github-light";

let highlighter: Promise<Highlighter> | undefined;

function languageOf(file: string): BundledLanguage | null {
  const extension = extname(file).slice(1).toLowerCase();
  if (prose.has(extension)) return null;
  const language = byName[basename(file)] ?? extension;
  return language in bundledLanguages || language in bundledLanguagesAlias ? (language as BundledLanguage) : null;
}

export async function commentsIn(source: string, language: BundledLanguage): Promise<{ line: number; text: string }[]> {
  highlighter ??= createHighlighter({ themes: [plain], langs: [] });
  const shiki = await highlighter;
  await shiki.loadLanguage(language);
  const { tokens } = shiki.codeToTokens(source, { lang: language, theme: plain, includeExplanation: "scopeName" });
  return tokens.flatMap((line, index) => {
    const text = line
      .flatMap((token) => token.explanation ?? [])
      .filter((part) => part.scopes.some((scope) => commentScope.test(scope.scopeName)))
      .map((part) => part.content)
      .join("")
      .trim();
    return text ? [{ line: index + 1, text }] : [];
  });
}

export function isBanned(text: string): boolean {
  return suppression.test(text) || !permitted.some((pattern) => pattern.test(text));
}

export async function bannedComments(root: string, files: string[]): Promise<string[]> {
  const found: string[] = [];
  for (const file of files) {
    const path = join(root, file);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    const language = languageOf(file);
    if (!language || !stat?.isFile() || stat.size > 500_000) continue;
    for (const { line, text } of await commentsIn(readFileSync(path, "utf8"), language))
      if (isBanned(text)) found.push(`${file}:${line} ${text.slice(0, 120)}`);
  }
  return found;
}
