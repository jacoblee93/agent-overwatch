/**
 * `overwatch dirs …` — manage the directories the watch can start threads in.
 * Run `overwatch dirs add` inside a project to make it pickable on the watch.
 * A running bridge picks up changes within a second (no restart).
 */
import { realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, resolve } from "node:path";
import { type Config, configPath, loadConfig, updateConfigFile } from "./config.ts";

const USAGE = `usage: overwatch dirs [list]
       overwatch dirs add [path] [--name "Display name"]   (path defaults to the current directory)
       overwatch dirs remove <id | path>`;

const tilde = (p: string) => (p === homedir() || p.startsWith(homedir() + "/") ? `~${p.slice(homedir().length)}` : p);

function slug(s: string) {
  return (
    s
      .toLowerCase()
      .replace(/[^a-z0-9_.-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "dir"
  );
}

function list(config: Config) {
  if (!config.directories.length) {
    console.log("No directories yet. Add one with: overwatch dirs add [path]");
    return;
  }
  const w = Math.max(...config.directories.map((d) => d.name.length));
  for (const d of config.directories) console.log(`${d.name.padEnd(w)}  ${tilde(d.path)}   (id: ${d.id})`);
}

export function dirs(args: string[]): number {
  const [sub = "list", ...rest] = args;
  switch (sub) {
    case "list":
    case "ls":
      list(loadConfig().config);
      return 0;

    case "add": {
      let name: string | undefined;
      let pathArg: string | undefined;
      for (let i = 0; i < rest.length; i++) {
        if (rest[i] === "--name") name = rest[++i];
        else if (rest[i]!.startsWith("--name=")) name = rest[i]!.slice(7);
        else if (!pathArg) pathArg = rest[i];
        else {
          console.log(USAGE);
          return 1;
        }
      }
      let path: string;
      try {
        path = realpathSync(resolve(pathArg ?? "."));
        if (!statSync(path).isDirectory()) throw new Error("not a directory");
      } catch {
        console.log(`Not a directory: ${pathArg ?? "."}`);
        return 1;
      }
      name = (name ?? basename(path)).trim() || path;
      const existing = loadConfig().config.directories.find((d) => d.path === path);
      if (existing) {
        console.log(`Already added as "${existing.name}" (id: ${existing.id}).`);
        return 0;
      }
      updateConfigFile((c) => {
        const taken = new Set(c.directories.map((d) => d.id));
        let id = slug(name!);
        for (let n = 2; taken.has(id); n++) id = `${slug(name!)}-${n}`;
        c.directories.push({ id, name: name!.slice(0, 64), path });
      });
      console.log(`Added "${name}" → ${tilde(path)}. It shows up in the watch's Directory picker.`);
      return 0;
    }

    case "remove":
    case "rm": {
      const target = rest[0];
      if (!target) {
        console.log(USAGE);
        return 1;
      }
      let asPath: string | undefined;
      try {
        asPath = realpathSync(resolve(target));
      } catch {}
      let removed: string | undefined;
      updateConfigFile((c) => {
        const i = c.directories.findIndex((d) => d.id === target || d.path === asPath);
        if (i >= 0) removed = c.directories.splice(i, 1)[0]!.name;
      });
      if (!removed) {
        console.log(`No directory "${target}". See: overwatch dirs`);
        return 1;
      }
      console.log(`Removed "${removed}". Existing threads there keep running.`);
      return 0;
    }

    default:
      console.log(`${USAGE}\n\nConfig: ${configPath()}`);
      return sub === "help" || sub === "--help" ? 0 : 1;
  }
}
