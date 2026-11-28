# agent-overwatch

The bridge and `overwatch` CLI for [Agent Overwatch](https://github.com/jacoblee93/agent-overwatch): start, watch and steer coding agents (Claude Code, Codex, Gemini CLI, any [ACP](https://agentclientprotocol.com) agent) from your Apple Watch. Approve tool calls, answer their questions and reply from your wrist.

It runs on your Mac, next to your code. The watch talks only to it, over mutual TLS with a certificate it gets when you pair.

## Install

Needs Node.js 22.18 or later.

```bash
pnpm add -g @jacoblee93/agent-overwatch   # or: npm install -g
overwatch init            # pick directories and agents
overwatch daemon start    # run it in the background (macOS)
overwatch pair            # shows a QR code: scan it with your iPhone's camera
```

Then install the AgentOverwatch app on your iPhone and Apple Watch. Your watch has to reach the bridge from wherever you are: see [Make it reachable](https://github.com/jacoblee93/agent-overwatch#4-make-it-reachable).

`overwatch doctor` checks the whole setup. `overwatch help` lists every command.

## Update

```bash
pnpm add -g @jacoblee93/agent-overwatch@latest && overwatch daemon restart
```

## Docs

Setup, how it works, the security model and the bridge API are in the [main README](https://github.com/jacoblee93/agent-overwatch#readme).

## License

MIT
