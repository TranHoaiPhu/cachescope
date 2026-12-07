import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(HERE, "..", "..");
const SKILLS_DIR = path.join(PLUGIN_ROOT, "skills");

let cachedSkills;

function parseSkillFile(skillFile) {
  const raw = fs.readFileSync(skillFile, "utf8").replace(/\r\n/g, "\n");
  const match = raw.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
  const fm = match ? match[1] : "";
  const content = (match ? match[2] : raw).trim();
  const dirName = path.basename(path.dirname(skillFile));
  const nameMatch = fm.match(/^name:\s*(.+)$/m);
  const id = (nameMatch ? nameMatch[1].trim().replace(/^["']|["']$/g, "") : dirName) || dirName;
  let description = "";
  const descBlock = fm.match(/^description:\s*[|>]-?\s*\n((?:[ \t]+.+\n?)+)/m);
  if (descBlock) {
    description = descBlock[1].split("\n").map((l) => l.trim()).filter(Boolean).join(" ");
  } else {
    const descLine = fm.match(/^description:\s*(.+)$/m);
    if (descLine) description = descLine[1].trim().replace(/^["']|["']$/g, "");
  }
  return { id, name: id, description, path: skillFile, content };
}

function loadSkills() {
  if (cachedSkills !== undefined) return cachedSkills;
  const list = [];
  try {
    for (const entry of fs.readdirSync(SKILLS_DIR, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const skillFile = path.join(SKILLS_DIR, entry.name, "SKILL.md");
      if (fs.existsSync(skillFile)) {
        list.push(parseSkillFile(skillFile));
      }
    }
  } catch {
    // Ignore missing skills directory.
  }
  cachedSkills = list;
  return cachedSkills;
}

// OpenCode v1 plugin factory.
export const CachescopePlugin = async () => ({
  config: async (cfg) => {
    cfg.skills = cfg.skills || {};
    cfg.skills.paths = Array.isArray(cfg.skills.paths) ? cfg.skills.paths : [];
    if (!cfg.skills.paths.includes(SKILLS_DIR)) {
      cfg.skills.paths.push(SKILLS_DIR);
    }
  },
});

// OpenCode v2 plugin definition.
const pluginV2 = {
  id: "cachescope",
  async setup(context) {
    if (!context?.skill?.transform) return;
    await context.skill.transform((draft) => {
      if (typeof draft?.add === "function") {
        for (const skill of loadSkills()) {
          if (typeof draft.get === "function" && draft.get(skill.id)) continue;
          draft.add(skill);
        }
      } else if (typeof draft?.source === "function") {
        draft.source({ type: "directory", path: SKILLS_DIR });
      }
    });
  },
};

export default pluginV2;
