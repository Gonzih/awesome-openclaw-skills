#!/usr/bin/env npx ts-node
/**
 * generate-manifest.ts
 *
 * Fetches all gonzih/skills-* repos from GitHub, parses SKILL.md frontmatter,
 * and outputs skills-manifest.json.
 *
 * Usage:
 *   npx ts-node generate-manifest.ts
 *
 * Requirements:
 *   - GitHub CLI (`gh`) authenticated
 *   - Node.js 18+
 *   - npm install -D typescript ts-node @types/node
 */

import { execSync } from "child_process";
import { writeFileSync } from "fs";

// ── Types ─────────────────────────────────────────────────────────────────────

interface SkillFrontmatter {
  name?: string;
  description?: string;
  license?: string;
  triggers?: string[];
  metadata?: {
    "skill-author"?: string;
    author?: string;
    "data-sources"?: string[];
    byok?: string[];
    compatibility?: string;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

interface SkillEntry {
  id: string;
  name: string;
  description: string;
  triggers: string[];
  byok: string[];
  dataSources: string[];
  license: string;
  author: string;
}

interface PackageEntry {
  package: string;
  npm: string;
  skills: SkillEntry[];
}

interface Manifest {
  version: string;
  generated: string;
  totalPackages: number;
  totalSkills: number;
  packages: PackageEntry[];
}

// ── GitHub API helpers ────────────────────────────────────────────────────────

function ghApi<T>(endpoint: string): T | null {
  try {
    const out = execSync(`gh api "${endpoint}"`, {
      encoding: "utf-8",
      stdio: ["pipe", "pipe", "pipe"],
    });
    return JSON.parse(out) as T;
  } catch {
    return null;
  }
}

function getSkillsRepos(): string[] {
  const repos = ghApi<Array<{ name: string }>>(
    "users/gonzih/repos?per_page=100"
  );
  if (!repos) return [];
  return repos
    .map((r) => r.name)
    .filter((n) => n.startsWith("skills-"))
    .sort();
}

function getSkillPaths(repo: string): string[] {
  const tree = ghApi<{ tree: Array<{ path: string }> }>(
    `repos/gonzih/${repo}/git/trees/main?recursive=1`
  );
  if (!tree?.tree) return [];
  return tree.tree
    .map((t) => t.path)
    .filter((p) => p.endsWith("SKILL.md") && p.startsWith("skills/"));
}

function fetchSkillContent(repo: string, path: string): string | null {
  const data = ghApi<{ content: string }>(
    `repos/gonzih/${repo}/contents/${path}`
  );
  if (!data?.content) return null;
  return Buffer.from(data.content, "base64").toString("utf-8");
}

// ── Frontmatter parser ────────────────────────────────────────────────────────

function parseFrontmatter(content: string): SkillFrontmatter {
  if (!content.startsWith("---")) return {};
  const end = content.indexOf("\n---", 3);
  if (end === -1) return {};
  const yaml = content.slice(4, end);

  const result: SkillFrontmatter = {};
  const lines = yaml.split("\n");
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Top-level key
    const topMatch = line.match(/^(\w[\w-]*):\s*(.*)/);
    if (topMatch) {
      const [, key, val] = topMatch;
      const trimmed = val.trim().replace(/^["']|["']$/g, "");

      if (trimmed === "" || trimmed === null) {
        // Could be a block (list or map)
        const children: string[] = [];
        const childMap: Record<string, string> = {};
        i++;
        while (i < lines.length && lines[i].startsWith("  ")) {
          const child = lines[i].slice(2);
          if (child.startsWith("- ")) {
            children.push(child.slice(2).trim().replace(/^["']|["']$/g, ""));
          } else {
            const cm = child.match(/^(\w[\w-]*):\s*(.*)/);
            if (cm) {
              const [, ck, cv] = cm;
              const cvTrimmed = cv.trim().replace(/^["']|["']$/g, "");
              if (cvTrimmed) {
                childMap[ck] = cvTrimmed;
              } else {
                // nested list
                const nested: string[] = [];
                i++;
                while (i < lines.length && lines[i].startsWith("    ")) {
                  const nl = lines[i].slice(4);
                  if (nl.startsWith("- ")) {
                    nested.push(nl.slice(2).trim().replace(/^["']|["']$/g, ""));
                  }
                  i++;
                }
                (childMap as Record<string, unknown>)[ck] = nested;
                continue;
              }
            }
          }
          i++;
        }

        if (children.length > 0) {
          (result as Record<string, unknown>)[key] = children;
        } else if (Object.keys(childMap).length > 0) {
          (result as Record<string, unknown>)[key] = childMap;
        }
        continue;
      } else if (trimmed.startsWith("[")) {
        // Inline JSON array
        try {
          (result as Record<string, unknown>)[key] = JSON.parse(trimmed);
        } catch {
          (result as Record<string, unknown>)[key] = trimmed
            .slice(1, -1)
            .split(",")
            .map((s) => s.trim().replace(/^["']|["']$/g, ""));
        }
      } else {
        (result as Record<string, unknown>)[key] = trimmed;
      }
    }
    i++;
  }

  return result;
}

/** Extract data sources from the Live Data Sources section of a SKILL.md */
function extractDataSources(content: string): string[] {
  const sources: string[] = [];
  let inSection = false;
  for (const line of content.split("\n")) {
    if (/data sources/i.test(line) && line.startsWith("#")) {
      inSection = true;
    } else if (line.startsWith("## ") && inSection) {
      inSection = false;
    } else if (inSection) {
      const m = line.match(/`([^`]+\.[a-z]{2,}[^`]*)`/);
      if (m) sources.push(m[1]);
    }
  }
  return [...new Set(sources)];
}

// ── Main ──────────────────────────────────────────────────────────────────────

function main() {
  console.log("Fetching gonzih/skills-* repos…");
  const repos = getSkillsRepos();
  console.log(`Found ${repos.length} repos`);

  const packages: PackageEntry[] = [];
  let totalSkills = 0;

  for (const repo of repos) {
    console.log(`\n📦 ${repo}`);
    const paths = getSkillPaths(repo);
    if (paths.length === 0) {
      console.log("  (no SKILL.md files)");
      continue;
    }

    const skills: SkillEntry[] = [];

    for (const path of paths) {
      const skillName = path.split("/")[1];
      const content = fetchSkillContent(repo, path);
      if (!content) {
        console.log(`  ✗ ${skillName} (fetch failed)`);
        continue;
      }

      const fm = parseFrontmatter(content);
      const meta = (fm.metadata ?? {}) as Record<string, unknown>;

      const byok = Array.isArray(meta.byok)
        ? (meta.byok as string[])
        : [];

      const dataSources = Array.isArray(meta["data-sources"])
        ? (meta["data-sources"] as string[])
        : extractDataSources(content);

      const author =
        (meta["skill-author"] as string) ??
        (meta.author as string) ??
        "gonzih";

      skills.push({
        id: `${repo.replace("skills-", "")}/${skillName}`,
        name: fm.name ?? skillName,
        description: fm.description ?? "",
        triggers: Array.isArray(fm.triggers) ? fm.triggers : [],
        byok,
        dataSources,
        license: fm.license ?? "",
        author,
      });
      totalSkills++;
      console.log(`  ✓ ${skillName}`);
    }

    packages.push({
      package: `@gonzih/${repo}`,
      npm: `https://www.npmjs.com/package/@gonzih/${repo}`,
      skills,
    });
  }

  const manifest: Manifest = {
    version: "2.0.0",
    generated: new Date().toISOString().slice(0, 10),
    totalPackages: packages.length,
    totalSkills,
    packages,
  };

  const out = "skills-manifest.json";
  writeFileSync(out, JSON.stringify(manifest, null, 2));
  console.log(
    `\n✅ Wrote ${out} — ${packages.length} packages, ${totalSkills} skills`
  );
}

main();
