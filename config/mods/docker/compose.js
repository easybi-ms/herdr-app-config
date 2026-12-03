import { exec } from "herdr";

const DEFAULT_NAMES = new Set(["compose.yaml", "compose.yml", "docker-compose.yaml", "docker-compose.yml"]);

const FIND_COMPOSE_FILES = `find "$1" -maxdepth "$2" \\( -name node_modules -o -name .git -o -name vendor \\) -prune -o -type f \\
  \\( -name 'compose*.y*ml' -o -name 'docker-compose*.y*ml' \\) ! -name '*override*' -print 2>/dev/null | sort`;

// Outside a git repo the folder may hold many unrelated projects, so only look in it directly.
export async function projectRoot(cwd) {
  const out = await exec("git", ["-C", cwd, "rev-parse", "--show-toplevel"], { timeout: 5000 }).catch(() => null);
  return out?.code === 0 ? { root: out.stdout.trim(), searchDepth: 3 } : { root: cwd, searchDepth: 1 };
}

export async function composeFiles({ root, searchDepth }) {
  const out = await exec("sh", ["-c", FIND_COMPOSE_FILES, "sh", root, String(searchDepth)], { timeout: 10000 });
  return out.stdout.split("\n").filter(Boolean).map((path) => ({
    path,
    dir: path.slice(0, path.lastIndexOf("/")),
    fileName: path.slice(path.lastIndexOf("/") + 1),
    relative: path.slice(root.length + 1),
  })).sort((a, b) => a.relative.split("/").length - b.relative.split("/").length
    || DEFAULT_NAMES.has(b.fileName) - DEFAULT_NAMES.has(a.fileName)
    || a.relative.localeCompare(b.relative));
}

// A default-named file must not be passed with -f: compose then skips its override file.
export function composeArgs(file, args) {
  const pick = DEFAULT_NAMES.has(file.fileName) ? [] : ["-f", file.path];
  return ["compose", "--project-directory", file.dir, ...pick, ...args];
}

export async function composeServices(file) {
  const out = await exec("docker", composeArgs(file, ["config", "--format", "json", "--no-interpolate"]), { cwd: file.dir, timeout: 15000 });
  if (out.code !== 0) throw new Error(out.stderr.trim().split("\n").pop() || "docker compose config failed");
  const config = JSON.parse(out.stdout);
  const services = Object.entries(config.services ?? {}).map(([name, s]) => ({
    name,
    image: s.image ?? null,
    buildContext: typeof s.build === "string" ? s.build : s.build?.context ?? null,
    publishedPorts: [...new Set((s.ports ?? []).map((p) => String(p.published ?? "")).filter((p) => /^\d+$/.test(p)))],
    dependsOn: Object.keys(s.depends_on ?? {}),
  }));
  return { project: config.name, services: services.sort((a, b) => a.name.localeCompare(b.name)) };
}
