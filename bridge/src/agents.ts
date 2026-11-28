/**
 * `overwatch agents …` — the ACP agents the watch can start threads with.
 * Any program that speaks ACP over stdio works; the command is run directly
 * (no shell), in the thread's directory. A running bridge picks up changes
 * within a second.
 *
 *   overwatch agents add codex --name "Codex" -- npx -y @zed-industries/codex-acp
 *   overwatch agents add box --name "Claude (sandbox)" --env FOO=bar -- ssh my-box npx -y @agentclientprotocol/claude-agent-acp
 */
import { type AgentConfig, agentKind, configPath, loadConfig, updateConfigFile } from "./config.ts";

const USAGE = `usage: overwatch agents [list]
       overwatch agents add <id> [--name "Display name"] [--env KEY=VALUE ...] -- <command> [args...]
       overwatch agents remove <id>

Any program that speaks ACP (Agent Client Protocol) over stdio works. The command runs directly,
not through a shell, in the thread's directory. Examples:
  overwatch agents add claude-code --name "Claude Code" -- npx -y @agentclientprotocol/claude-agent-acp
  overwatch agents add codex --name Codex -- npx -y @zed-industries/codex-acp
  overwatch agents add deepagents --name "Deep Agents" -- dcode --acp
  overwatch agents add gemini --name "Gemini CLI" -- gemini --experimental-acp`;

const ID_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const ENV_RE = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s;

function list() {
  const { agents } = loadConfig().config;
  if (!agents.length) {
    console.log("No agents. Add one with: overwatch agents add <id> -- <command> [args...]");
    return;
  }
  const w = Math.max(...agents.map((a) => a.id.length));
  for (const a of agents) {
    const env = Object.keys(a.env ?? {});
    console.log(
      `${a.id.padEnd(w)}  ${a.name}  (${agentKind(a)})\n${" ".repeat(w)}  ${[a.command, ...(a.args ?? [])].join(" ")}${env.length ? `  [env: ${env.join(", ")}]` : ""}`,
    );
  }
}

export function agents(argv: string[]): number {
  const [sub = "list", ...rest] = argv;
  switch (sub) {
    case "list":
    case "ls":
      list();
      return 0;

    case "add": {
      const sep = rest.indexOf("--");
      const opts = sep >= 0 ? rest.slice(0, sep) : rest;
      const command = sep >= 0 ? rest.slice(sep + 1) : [];
      const [id, ...flags] = opts;
      if (!id || !ID_RE.test(id) || !command.length) {
        console.log(USAGE);
        return 1;
      }
      let name = id;
      const env: Record<string, string> = {};
      for (let i = 0; i < flags.length; i++) {
        if (flags[i] === "--name" && flags[i + 1] !== undefined) name = flags[++i]!;
        else if (flags[i] === "--env" && flags[i + 1] !== undefined) {
          const m = ENV_RE.exec(flags[++i]!);
          if (!m) {
            console.log(`--env takes KEY=VALUE, got "${flags[i]}"`);
            return 1;
          }
          env[m[1]!] = m[2]!;
        } else {
          console.log(USAGE);
          return 1;
        }
      }
      const agent: AgentConfig = { id, name, command: command[0]!, args: command.slice(1) };
      if (Object.keys(env).length) agent.env = env;
      let replaced = false;
      try {
        updateConfigFile((c) => {
          replaced = c.agents.some((a) => a.id === id);
          c.agents = [...c.agents.filter((a) => a.id !== id), agent];
        });
      } catch (e) {
        console.log(`Couldn't save: ${(e as Error).message}`);
        return 1;
      }
      console.log(`${replaced ? "Updated" : "Added"} "${name}" (${id}). It shows up in the watch's agent picker.`);
      if (Object.keys(env).length)
        console.log(`Its env is stored in ${configPath()} (0600). For secrets, prefer exporting them in your shell profile.`);
      return 0;
    }

    case "remove":
    case "rm": {
      const id = rest[0];
      if (!id) {
        console.log(USAGE);
        return 1;
      }
      let removed: string | undefined;
      updateConfigFile((c) => {
        removed = c.agents.find((a) => a.id === id)?.name;
        c.agents = c.agents.filter((a) => a.id !== id);
      });
      if (!removed) {
        console.log(`No agent "${id}". See: overwatch agents`);
        return 1;
      }
      console.log(`Removed "${removed}". Running threads keep going.`);
      return 0;
    }

    default:
      console.log(USAGE);
      return sub === "help" || sub === "--help" ? 0 : 1;
  }
}
