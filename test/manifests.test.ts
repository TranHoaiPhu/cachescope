import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
// Compiled tests run from .test-dist/test/; go two levels up to repo root.
const REPO_ROOT = resolve(HERE, "..", "..");

function readJson(relPath: string): Record<string, unknown> {
  const full = join(REPO_ROOT, relPath);
  assert.ok(existsSync(full), `Missing manifest: ${relPath}`);
  return JSON.parse(readFileSync(full, "utf8")) as Record<string, unknown>;
}

describe("multi-harness plugin manifests", () => {
  it("keeps name and version synchronized across all harness manifests", () => {
    const pkg = readJson("package.json");
    const name = pkg.name as string;
    const version = pkg.version as string;
    assert.equal(name, "cachescope");
    assert.ok(typeof version === "string" && version.length > 0);

    const directManifests = [
      "plugin.json",
      "gemini-extension.json",
      ".claude-plugin/plugin.json",
      ".codex-plugin/plugin.json",
      ".cursor-plugin/plugin.json",
    ];
    for (const rel of directManifests) {
      const m = readJson(rel);
      assert.equal(m.name, name, `${rel}: name mismatch`);
      assert.equal(m.version, version, `${rel}: version mismatch`);
      if (typeof m.logo === "string") {
        assert.ok(existsSync(join(REPO_ROOT, m.logo)), `${rel}: missing logo ${m.logo}`);
      }
      if (typeof m.contextFileName === "string") {
        assert.ok(existsSync(join(REPO_ROOT, m.contextFileName)), `${rel}: missing contextFileName`);
      }
    }

    for (const rel of [".claude-plugin/marketplace.json", ".agents/plugins/marketplace.json"]) {
      const m = readJson(rel);
      const rawPlugins = m.plugins;
      assert.ok(Array.isArray(rawPlugins) && rawPlugins.length > 0, `${rel}: empty plugins`);
      const plugins = rawPlugins as Array<{ name: string; version: string }>;
      const entry: { name: string; version: string } | undefined = plugins.find((p) => p.name === name);
      if (!entry) {
        assert.fail(`${rel}: missing plugin entry for ${name}`);
      }
      assert.equal(entry.version, version, `${rel}: version mismatch`);
    }

    const serverJson = readJson("server.json");
    assert.equal(serverJson.name, pkg.mcpName, "server.json name must match package.json mcpName");
    assert.equal(serverJson.version, version, "server.json version mismatch");
    assert.ok(
      typeof serverJson.description === "string" &&
        serverJson.description.length >= 1 &&
        serverJson.description.length <= 100,
      "server.json description must be 1..100 chars per MCP Registry schema",
    );
    const packages = serverJson.packages as Array<{ identifier: string; version: string }>;
    assert.equal(packages[0]?.identifier, name);
    assert.equal(packages[0]?.version, version);

    const jsrJson = readJson("jsr.json");
    assert.equal(jsrJson.name, "@tranhoaiphu/cachescope", "jsr.json name mismatch");
    assert.equal(jsrJson.version, version, "jsr.json version mismatch");

    const pyproject = readFileSync(join(REPO_ROOT, "python", "pyproject.toml"), "utf8");
    const pyVersion = pyproject.match(/^version\s*=\s*"([^"]+)"/m)?.[1];
    assert.equal(pyVersion, version, "python/pyproject.toml version mismatch");

    const cargoToml = readFileSync(join(REPO_ROOT, "rust", "Cargo.toml"), "utf8");
    const cargoVersion = cargoToml.match(/^version\s*=\s*"([^"]+)"/m)?.[1];
    assert.equal(cargoVersion, version, "rust/Cargo.toml version mismatch");
  });

  it("exposes valid MCP stdio configs, skills, rules, commands, and OpenCode plugin", async () => {
    for (const rel of [".mcp.json", "mcp.json", "mcp_config.json"]) {
      const cfg = readJson(rel);
      const servers = cfg.mcpServers as Record<string, { command: string; args: string[] }>;
      assert.ok(servers?.cachescope, `${rel}: missing cachescope server`);
      assert.equal(servers.cachescope.command, "npx");
      assert.deepEqual(servers.cachescope.args, ["-y", "cachescope", "--mcp"]);
    }

    const smithery = readFileSync(join(REPO_ROOT, "smithery.yaml"), "utf8");
    assert.match(smithery, /command:\s*'npx'/);
    assert.match(smithery, /'--mcp'/);

    const skillPath = join(REPO_ROOT, "skills", "cachescope", "SKILL.md");
    const skillText = readFileSync(skillPath, "utf8");
    assert.match(skillText, /^---\r?\nname:\s*cachescope\r?\ndescription:\s*Use when/m);

    for (const cmd of ["commands/cache-audit.md", "commands/cache-fix.md", "prompts/cache-fix.md"]) {
      const text = readFileSync(join(REPO_ROOT, cmd), "utf8");
      assert.match(text, /^---\r?\ndescription:\s*.+/m, `${cmd}: missing description frontmatter`);
    }

    assert.ok(existsSync(join(REPO_ROOT, "assets", "demo.svg")), "Missing assets/demo.svg");
    assert.ok(existsSync(join(REPO_ROOT, "action.yml")), "Missing action.yml");
    assert.ok(existsSync(join(REPO_ROOT, "Dockerfile")), "Missing Dockerfile");
    assert.ok(existsSync(join(REPO_ROOT, "flake.nix")), "Missing flake.nix");
    assert.ok(
      existsSync(join(REPO_ROOT, ".github", "workflows", "publish-ghcr.yml")),
      "Missing .github/workflows/publish-ghcr.yml",
    );
    assert.ok(
      existsSync(join(REPO_ROOT, ".github", "workflows", "release-binaries.yml")),
      "Missing .github/workflows/release-binaries.yml",
    );

    const opencodePath = join(REPO_ROOT, ".opencode", "plugins", "cachescope.js");
    assert.ok(existsSync(opencodePath));
    const mod = (await import(new URL(`file://${opencodePath.replace(/\\/g, "/")}`).href)) as {
      CachescopePlugin: () => Promise<{ config: (cfg: { skills?: { paths?: string[] } }) => Promise<void> }>;
      default: { id: string; setup: (ctx: unknown) => Promise<void> };
    };
    assert.equal(typeof mod.CachescopePlugin, "function");
    assert.equal(mod.default.id, "cachescope");
    const cfg: { skills?: { paths?: string[] } } = {};
    const v1 = await mod.CachescopePlugin();
    await v1.config(cfg);
    assert.ok(cfg.skills?.paths?.some((p) => p.endsWith("skills")));

    const added: Array<{ id: string }> = [];
    await mod.default.setup({
      skill: {
        transform: async (fn: (draft: { add: (s: { id: string }) => void }) => void) => {
          fn({ add: (s) => added.push(s) });
        },
      },
    });
    assert.equal(added[0]?.id, "cachescope");
  });
});
