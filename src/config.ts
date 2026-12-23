import { homedir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const home = process.env.FOUNDRY_HOME ?? join(homedir(), "foundry-work");

export const config = {
  root,
  home,
  database: join(home, "foundry.db"),
  phone: join(home, "phone.json"),
  roster: join(root, "roster"),
  pstack: join(root, "vendor", "pstack"),
  browsers: join(homedir(), ".cache", "ms-playwright"),
  port: Number(process.env.FOUNDRY_PORT ?? 4170),
  website: join(root, "dist"),
  attachmentLimitBytes: 300 * 1024 ** 2,
  parallelBuilders: 6,
  parallelVerifiers: 4,
  roundsBeforeAsking: 3,
  commandTimeoutMs: 10 * 60_000,
  allowedDomains: [
    "registry.npmjs.org",
    "registry.yarnpkg.com",
    "nodejs.org",
    "pypi.org",
    "files.pythonhosted.org",
    "crates.io",
    "*.crates.io",
    "proxy.golang.org",
    "sum.golang.org",
    "rubygems.org",
    "repo.maven.apache.org",
    "github.com",
    "codeload.github.com",
    "*.githubusercontent.com",
    "cdn.playwright.dev",
  ],
};
